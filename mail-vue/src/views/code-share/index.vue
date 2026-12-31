<template>
  <main class="shares" v-if="canManageShares()">
    <div class="wrap">
      <section>
        <header>
          <h2>生成接码链接</h2>
          <span class="muted">最新验证码与收件箱</span>
        </header>
        <form id="form" @submit.prevent="issue">
          <div class="grid">
            <div>
              <label for="account">收件地址</label>
              <input id="account" v-model.trim="input" required list="suggestions" maxlength="254"
                     autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="输入前缀或完整邮箱"
                     :disabled="busy === 'issue'" aria-describedby="hint">
              <datalist id="suggestions">
                <option v-for="a in suggestions" :key="a.accountId" :value="a.address"/>
              </datalist>
              <small id="hint">{{ address || '仅填前缀会补全 @' + domain }} · 主邮箱和他人地址不可用</small>
            </div>
            <div>
              <label for="minutes">有效期</label>
              <select v-model="preset" id="minutes" :disabled="busy === 'issue'">
                <option v-for="n in [5,15,30,60]" :value="n" :key="n">{{ n === 60 ? '1 小时' : n + ' 分钟' }}</option>
                <option value="custom">自定义</option>
                <option value="permanent">永久</option>
              </select>
              <div v-if="preset === 'custom'" class="pair">
                <input id="duration" v-model="amount" inputmode="numeric" required placeholder="正整数"
                       aria-label="自定义时长" :disabled="busy === 'issue'" :aria-invalid="!valid">
                <select v-model="unit" id="unit" aria-label="时长单位" :disabled="busy === 'issue'">
                  <option :value="1">分钟</option><option :value="60">小时</option><option :value="1440">天</option>
                </select>
              </div>
              <small v-if="permanent" class="warning" id="warning">永久有效，需手动撤销</small>
              <small v-else-if="!valid" class="warning">请输入 1 至 {{ 43200 / unit }} 的整数，最长 30 天</small>
              <small v-else>预计 {{ date(now + minutes * 60) }} 到期</small>
            </div>
            <el-button id="issue" type="primary" native-type="submit" size="large" :loading="busy === 'issue'"
                       :disabled="!ready || !!busy || !valid || !input">{{ existing ? '重新签发' : '生成链接' }}</el-button>
          </div>
          <p class="notice">持有新链接的人能查看该地址的全部来信和正文，包括签发前的历史邮件。请使用专用地址，勿绑定重要账号。旧版接码链接需重新签发才能查看收件箱。</p>
        </form>
        <div id="result" v-if="result">
          <header><h3>链接已生成</h3><span>{{ result.expiresAt === null ? '永久有效' : '有效至 ' + date(result.expiresAt) }}</span></header>
          <div class="field" v-for="field in fields" :key="field.id">
            <label :for="field.id">{{ field.label }}</label>
            <textarea :id="field.id" readonly autocomplete="off" spellcheck="false" :rows="field.rows"
                      :value="field.value" @focus="$event.target.select()"></textarea>
            <el-button @click="copy(field.value, field.id)">复制{{ field.id === 'link' ? '链接' : '邮箱' }}</el-button>
          </div>
          <div class="actions">
            <el-button type="primary" plain id="copy" @click="copy(formatted, 'formatted')">复制完整信息</el-button>
            <el-button text id="clearResult" @click="dismiss">清除本页结果</el-button>
          </div>
          <textarea v-if="manual" readonly :value="formatted" rows="6" id="formatted" aria-label="手动复制完整信息"></textarea>
          <small>仅显示一次，{{ seconds }} 秒后或切换页面时清除。清除不会撤销链接或清空剪贴板。</small>
        </div>
        <p v-if="message" id="message" role="status" :class="{warning: failed}">{{ message }}</p>
      </section>

      <section id="active">
        <header>
          <h2>有效链接 <span class="count">{{ active.length }}</span></h2>
          <el-button :loading="busy === 'list'" :disabled="!!busy" @click="load">刷新列表</el-button>
        </header>
        <div class="filters">
          <input type="search" v-model.trim="search" placeholder="搜索邮箱地址" aria-label="搜索邮箱地址">
          <select v-model="filter" aria-label="筛选有效期">
            <option value="all">全部有效期</option><option value="limited">限时</option>
            <option value="soon">1 小时内到期</option><option value="forever">永久</option>
          </select>
        </div>
        <p class="empty" v-if="!ready">{{ busy ? '正在加载链接…' : '暂时无法加载，请刷新列表重试。' }}</p>
        <p class="empty" v-else-if="!filtered.length">{{ active.length ? '没有匹配的地址，请调整筛选条件。' : '暂无有效链接。生成后可在这里查看有效期或撤销。' }}</p>
        <div v-for="row in visible" :key="row.shareId" class="row">
          <div><b>{{ row.address }}</b><small>{{ date(row.issuedAt) }} 签发</small></div>
          <div>
            <el-tag :type="row.expiresAt === null ? 'info' : soon(row) ? 'warning' : 'success'" effect="light">
              {{ row.expiresAt === null ? '永久' : '剩余 ' + remaining(row.expiresAt - now) }}
            </el-tag>
            <small v-if="row.expiresAt">{{ date(row.expiresAt) }} 到期</small>
          </div>
          <div class="actions">
            <el-button link type="primary" :disabled="!!busy" @click="reuse(row)">重新签发</el-button>
            <el-button link type="danger" class="revoke" :disabled="!!busy" @click="revoke(row)">撤销</el-button>
          </div>
        </div>
        <el-pagination v-if="filtered.length > size" small layout="prev, pager, next" :pager-count="5"
                       v-model:current-page="page" :total="filtered.length" :page-size="size"/>
      </section>
    </div>
  </main>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { canManageShares } from '@/perm/perm.js'

const domain = 'frog755.cc.cd'
const input = ref(''), preset = ref(15), unit = ref(60), amount = ref('2')
const address = computed(() => !input.value ? '' : (input.value.includes('@') ? input.value : input.value + '@' + domain).toLowerCase())
const minutes = computed(() => preset.value === 'custom' ? Number(amount.value) * unit.value : preset.value)
const permanent = computed(() => preset.value === 'permanent')
const valid = computed(() => preset.value !== 'custom' ||
  (/^[1-9][0-9]*$/.test(amount.value) && minutes.value <= 43200))
const busy = ref(''), ready = ref(false), failed = ref(false), message = ref('')
const accounts = ref([]), result = ref(null), manual = ref(false)
const search = ref(''), filter = ref('all'), page = ref(1), size = 10
const clock = ref(Date.now()), offset = ref(0), clearAt = ref(0)
const now = computed(() => Math.floor((clock.value + offset.value) / 1000))
const seconds = computed(() => Math.max(0, Math.ceil((clearAt.value - clock.value) / 1000)))
const suggestions = computed(() => accounts.value.filter(a => a.accountId))
const active = computed(() => accounts.value.filter(a => a.shareId && (a.expiresAt === null || a.expiresAt > now.value))
  .sort((a,b) => b.issuedAt - a.issuedAt))
const existing = computed(() => active.value.find(a => a.address.toLowerCase() === address.value))
const soon = a => a.expiresAt !== null && a.expiresAt - now.value <= 3600
const filtered = computed(() => active.value.filter(a => a.address.toLowerCase().includes(search.value.toLowerCase()) &&
  (filter.value === 'all' || (filter.value === 'soon' ? soon(a) : filter.value === (a.expiresAt === null ? 'forever' : 'limited')))))
const visible = computed(() => filtered.value.slice((page.value - 1) * size, page.value * size))
watch([search, filter], () => page.value = 1)
watch(() => filtered.value.length, n => page.value = Math.min(page.value, Math.ceil(n / size) || 1))

function date(s) {
  return new Date(s * 1000).toLocaleString('zh-CN',{hour12:false})
}
function remaining(s) {
  if (s >= 86400) return Math.floor(s/86400) + ' 天 ' + Math.floor(s%86400/3600) + ' 小时'
  if (s >= 3600) return Math.floor(s/3600) + ' 小时 ' + Math.floor(s%3600/60) + ' 分'
  return Math.floor(s/60) + ' 分 ' + s%60 + ' 秒'
}
const fields = computed(() => result.value ? [
  {label:'邮箱账号',id:'email',rows:result.value.address.length > 30 ? 2 : 1,value:result.value.address},
  {label:'接码链接',id:'link',rows:3,value:result.value.url}
] : [])
const formatted = computed(() => fields.value.map(f => f.label + '：' + f.value).join('\n'))
let revision = 0, timer, interval, disposed = false
function feedback(text, error = false) {
  message.value = text
  failed.value = error
}
function forget() {
  revision++
  clearTimeout(timer)
  manual.value = false
  result.value = null
}
function dismiss() {
  if (result.value) feedback('本页结果已清除。如需停用，请在下方撤销。')
  forget()
}
watch([input, preset, amount, unit], () => { forget(); feedback('') }, {flush:'sync'})
async function copy(value,id) {
  const version = revision
  try {
    await navigator.clipboard.writeText(value)
    if (version === revision) feedback('已复制，请注意剪贴板安全。')
  } catch {
    if (version !== revision) return
    manual.value = id === 'formatted'
    await nextTick()
    if (version !== revision) return
    document.getElementById(id)?.select()
    feedback('无法访问剪贴板，请手动复制选中的内容。',true)
  }
}

async function request(op, data, success) {
  if (busy.value || disposed || !canManageShares()) return
  busy.value = op
  feedback('')
  try {
    const token = localStorage.getItem('token')
    if (!token) throw Error('登录已失效，请重新登录。')
    const response = await fetch('/api/code-share/' + op, {
      method:'POST', credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer',
      headers:{Authorization:token, 'Content-Type':'application/json'}, body:JSON.stringify(data),
      signal:AbortSignal.timeout(15000)
    })
    const value = await response.json()
    if (disposed || !canManageShares()) return
    if (value?.code === 401 || localStorage.getItem('token') !== token) {
      forget()
      accounts.value = []
      ready.value = false
      throw Error('登录已更改或失效，请重新加载页面。')
    }
    if (response.status === 404 && op === 'issue') throw Error('无法签发，请检查收件地址、权限及无人收件设置。')
    if (!response.ok || value?.code) throw Error('操作未完成，请检查权限并刷新列表确认状态。')
    clock.value = Date.now()
    const serverTime = op === 'list' ? value[0]?.serverTime : value.serverTime
    if (serverTime) offset.value = serverTime * 1000 - clock.value
    success(value)
  } catch (error) {
    if (op === 'list' || op === 'issue' && error.name !== 'Error') ready.value = false
    feedback(error.name === 'Error' ? error.message : '请求失败，请刷新列表核对状态后再试。', true)
  } finally {
    busy.value = ''
  }
}
function load() {
  request('list', {}, rows => {
    accounts.value = rows
    ready.value = true
    if (result.value && !rows.some(a => a.shareId === result.value.shareId)) dismiss()
  })
}
function issue() {
  if (!ready.value || !address.value || !valid.value || busy.value || document.hidden) return
  if (existing.value && !confirm('确认重新签发 ' + address.value + '？旧链接会立即失效。')) return
  forget()
  const version = revision
  const account = suggestions.value.find(a => a.address.toLowerCase() === address.value)
  request('issue', {address:address.value, minutes:minutes.value, accountId:account?.accountId}, ({key,...grant}) => {
    accounts.value = [grant,...accounts.value.filter(a => a.address.toLowerCase() !== grant.address)]
    page.value = 1
    filter.value = 'all'
    search.value = ''
    if (version !== revision || document.hidden) {
      feedback('链接已生成，切换页面后结果已清除。可在下方撤销。')
      return
    }
    // Keep both fields in the fragment. Escape delimiters in the local part.
    const mailbox = encodeURIComponent(grant.address).replace('%40', '@').replace(/%2B/g, '+')
    result.value = {...grant, url:location.origin + '/api/code-share/view#' + mailbox + '/' + key}
    clearAt.value = Date.now() + 60000
    timer = setTimeout(dismiss,60000)
    nextTick(() => document.getElementById('result')?.scrollIntoView({block:'nearest'}))
  })
}
function reuse(row) {
  forget()
  input.value = row.address
  const n = row.expiresAt === null ? 'permanent' : (row.expiresAt - row.issuedAt)/60
  preset.value = [5,15,30,60,'permanent'].includes(n) ? n : 'custom'
  if (preset.value === 'custom') {
    unit.value = n % 1440 === 0 ? 1440 : n % 60 === 0 ? 60 : 1
    amount.value = String(n / unit.value)
  }
  const account = document.getElementById('account')
  account.focus()
  account.scrollIntoView({block:'center'})
}
function revoke(row) {
  if (!confirm('立即撤销 ' + row.address + ' 的链接？此操作无法撤回。')) return
  if (result.value?.shareId === row.shareId) forget()
  request('revoke',{shareId:row.shareId}, () => {
    accounts.value = accounts.value.filter(a => a.shareId !== row.shareId || a.accountId)
    const account = accounts.value.find(a => a.shareId === row.shareId)
    if (account) account.shareId = null
    feedback('已撤销。对方已复制的内容无法收回。')
  })
}
function visibility() {
  if (document.hidden) dismiss()
  else clock.value = Date.now()
}
function restore(e) {
  if (e.persisted) location.reload()
}
function sessionChanged(e) {
  if (!e.key || e.key === 'token') {
    forget()
    location.reload()
  }
}
onMounted(() => {
  load()
  interval = setInterval(() => {
    clock.value = Date.now()
    if (result.value && (!seconds.value || (result.value.expiresAt && result.value.expiresAt <= now.value))) dismiss()
  },1000)
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('pagehide', dismiss)
  window.addEventListener('pageshow', restore)
  window.addEventListener('storage', sessionChanged)
})
onBeforeUnmount(() => {
  disposed = true
  forget()
  clearInterval(interval)
  document.removeEventListener('visibilitychange', visibility)
  window.removeEventListener('pagehide', dismiss)
  window.removeEventListener('pageshow', restore)
  window.removeEventListener('storage', sessionChanged)
})
</script>

<style scoped>
.shares{height:100%;min-width:0;overflow:auto;background:var(--settings-page-background);color:var(--el-text-color-primary)}
.wrap{max-width:1100px;margin:auto;padding:clamp(12px,3vw,36px)}
section{border:1px solid var(--light-border);background:var(--el-bg-color);border-radius:12px;padding:clamp(16px,2.4vw,28px);margin-bottom:20px}
header,.actions,.pair,.filters{display:flex;align-items:center;gap:12px}
header{justify-content:space-between;margin-bottom:18px;flex-wrap:wrap}
h2{font-size:18px}h3{font-size:16px}
.count{color:var(--el-color-primary);margin-left:5px;font-size:15px}
small,.muted{display:block;color:var(--regular-text-color);font-size:13px}
small{margin-top:6px}
.grid,.row,.field{display:grid;align-items:center;gap:16px;grid-template-columns:minmax(0,1.5fr) minmax(210px,1fr) auto}
.grid{align-items:start}
.grid>button{margin-top:28px}
label{display:block;font-weight:600;line-height:22px;margin-bottom:6px}
input,textarea,select{display:block;border:1px solid var(--el-border-color);border-radius:6px;color:inherit;background:var(--el-bg-color);width:100%;min-width:0;padding:8px 12px;height:40px}
input:focus,textarea:focus,select:focus,button:focus-visible{outline:2px solid var(--el-color-primary);outline-offset:1px}
.pair{margin-top:10px}.pair select{width:100px}
.notice{color:var(--regular-text-color);background:var(--el-fill-color-light);padding:10px 14px;font-size:13px;border-radius:6px;margin-top:18px}
.warning,#message.warning{color:var(--el-color-danger)}
#message{color:var(--el-color-primary);margin-top:14px}
#result{background:var(--el-color-primary-light-9);border:1px solid var(--el-color-primary-light-7);border-radius:8px;margin-top:20px;padding:16px}
.field{grid-template-columns:68px minmax(0,1fr) auto;margin-bottom:12px}
textarea{font:14px/1.5 ui-monospace,monospace;overflow-wrap:anywhere;resize:none;min-height:40px;height:auto;field-sizing:content}
.actions{flex-wrap:wrap;gap:6px}
.actions button{margin-left:0}
.filters{margin-bottom:18px}.filters select{max-width:165px}
.row{padding:16px 0;border-top:1px solid var(--el-border-color-lighter)}
.row:last-child{padding-bottom:0}
.row .actions{gap:16px}
.empty{text-align:center;color:var(--regular-text-color);padding:28px 10px}
b,small{overflow-wrap:anywhere}
.el-pagination{margin-top:18px;justify-content:center}
@media(max-width:850px){
  .grid,.row{grid-template-columns:minmax(0,1fr);gap:12px}
  .grid>button{margin-top:0}
  .field{grid-template-columns:1fr auto;gap:6px}
  .field textarea{grid-column:1/-1;grid-row:2}
  #link{min-height:130px}
  #email{min-height:60px}
  .filters select{max-width:45%}
  .filters{gap:6px}
  .actions{gap:8px}
  header{gap:6px}
}
</style>
