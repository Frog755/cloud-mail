import app from '../hono/hono';
import { manage } from '../code-share/http.js';

app.post('/code-share/list', manage);
app.post('/code-share/issue', manage);
app.post('/code-share/revoke', manage);
