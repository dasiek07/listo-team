// Listo Team – synchronizacja z Kalendarzem Google w obie strony (konto usługowe „robot”).
//  • op=push   – wydarzenie z Listo → Google (wywołuje baza po każdej zmianie, nagłówek x-push-secret)
//  • op=delete – usunięcie w Google
//  • op=pull   – zmiany z Google → Listo (co 2 min z pg_cron; full=true raz na dobę)
//  • op=link / unlink / status – wywołuje aplikacja (token zalogowanej osoby)
// Wdrożenie: Edge Functions → nowa funkcja „gsync”, wyłączone „Verify JWT”.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const API = 'https://www.googleapis.com/calendar/v3';
const FOOTER = '\n\n— Listo Team';

// ---------- konfiguracja i token Google ----------
let cfg: { sa: { client_email: string; private_key: string }; secret: string } | null = null;
async function config() {
  if (cfg) return cfg;
  const { data, error } = await sb.rpc('gsync_config');
  if (error) throw error;
  if (!data?.google_sa) throw new Error('Brak klucza robota Google');
  cfg = { sa: JSON.parse(data.google_sa), secret: data.push_secret };
  return cfg;
}
const b64url = (b: Uint8Array | string) => btoa(typeof b === 'string' ? b : String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let tok: { v: string; exp: number } | null = null;
async function gtoken() {
  if (tok && tok.exp > Date.now() + 60000) return tok.v;
  const { sa } = await config(), now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/calendar', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${claim}`)));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64url(sig)}` }) });
  const j = await r.json();
  if (!r.ok) throw new Error('Google: ' + (j.error_description || j.error || r.status));
  tok = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tok.v;
}
async function gapi(method: string, path: string, body?: unknown) {
  const r = await fetch(API + path, { method, headers: { Authorization: 'Bearer ' + await gtoken(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text();
  let data: any = null; try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
  return { ok: r.ok, status: r.status, data };
}
const enc = encodeURIComponent;

// ---------- daty ----------
const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const addMin = (hm: string, m: number) => { const [h, mm] = hm.split(':').map(Number), t = Math.min(23 * 60 + 59, h * 60 + mm + m); return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
function local(iso: string, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}

// ---------- Listo → Google ----------
function toGoogle(id: string, ws: string, d: any, tz: string) {
  const ev: any = { summary: d.title || '(bez tytułu)', location: d.location || '', description: (d.description || '') + FOOTER, extendedProperties: { private: { listo: id, ws } } };
  if (d.time) {
    const end = d.endTime && (d.endDue || d.endTime > d.time) ? d.endTime : addMin(d.time, 60);
    ev.start = { dateTime: `${d.due}T${d.time}:00`, timeZone: tz };
    ev.end = { dateTime: `${d.endDue || d.due}T${end}:00`, timeZone: tz };
  } else {
    ev.start = { date: d.due }; ev.end = { date: addDays(d.endDue || d.due, 1) };
  }
  return ev;
}
async function targetCal(ws: string, d: any) {
  if (d.cal === 'personal') {
    if (!d.owner) return null;
    const { data } = await sb.from('ws_gcal_links').select('cal_id').eq('workspace_id', ws).eq('user_id', d.owner).maybeSingle();
    return data?.cal_id || null;
  }
  const { data } = await sb.from('ws_gsync').select('work_cal').eq('workspace_id', ws).maybeSingle();
  return data?.work_cal || null;
}
async function tzOf(ws: string) { const { data } = await sb.from('workspaces').select('timezone').eq('id', ws).single(); return data?.timezone || 'Europe/Warsaw'; }
async function push(ws: string, id: string) {
  const { data: row } = await sb.from('ws_items').select('data').eq('workspace_id', ws).eq('id', id).maybeSingle();
  const d = row?.data; if (!d || d.kind !== 'event' || !d.due) return { skipped: true };
  const cal = await targetCal(ws, d);
  if (d.gid && d.gcal && d.gcal !== cal) { await gapi('DELETE', `/calendars/${enc(d.gcal)}/events/${enc(d.gid)}`); d.gid = null; }
  if (!cal) { if (d.gid) await sb.rpc('gsync_mark', { ws, item: id, gid: null, gcal: null }); return { skipped: 'no-calendar' }; }
  const ev = toGoogle(id, ws, d, await tzOf(ws));
  let r = d.gid ? await gapi('PATCH', `/calendars/${enc(cal)}/events/${enc(d.gid)}`, ev) : null;
  if (!r || r.status === 404 || r.status === 410) r = await gapi('POST', `/calendars/${enc(cal)}/events`, ev);
  if (!r.ok) throw new Error('Google ' + r.status + ': ' + JSON.stringify(r.data?.error?.message || r.data));
  await sb.rpc('gsync_mark', { ws, item: id, gid: r.data.id, gcal: cal });
  return { ok: true, gid: r.data.id };
}

// ---------- Google → Listo ----------
const shortHash = async (s: string) => { const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); return Array.from(h.slice(0, 8)).map(b => b.toString(16).padStart(2, '0')).join(''); };
async function pullCal(ws: string, cal: string, scope: 'work' | 'personal', owner: string | null, since: string | null, tz: string, emails: Map<string, string>) {
  const now = Date.now(), timeMin = new Date(now - 30 * 864e5).toISOString(), timeMax = new Date(now + 180 * 864e5).toISOString();
  const { data: rows } = await sb.from('ws_items').select('id, data').eq('workspace_id', ws).eq('kind', 'task').eq('data->>gcal', cal);
  const byGid = new Map<string, any>((rows || []).filter(r => r.data?.gid).map(r => [r.data.gid, r]));
  const seen = new Set<string>();
  let page: string | undefined, n = 0;
  do {
    const q = new URLSearchParams({ singleEvents: 'true', showDeleted: since ? 'true' : 'false', maxResults: '250', timeMin, timeMax });
    if (since) q.set('updatedMin', since);
    if (page) q.set('pageToken', page);
    const r = await gapi('GET', `/calendars/${enc(cal)}/events?${q}`);
    if (!r.ok) throw new Error(`Google ${r.status}: ${r.data?.error?.message || ''}`);
    for (const e of r.data.items || []) {
      seen.add(e.id);
      let row = byGid.get(e.id);
      const lid = e.extendedProperties?.private?.listo;
      if (!row && lid && e.extendedProperties?.private?.ws === ws) { const { data } = await sb.from('ws_items').select('id, data').eq('workspace_id', ws).eq('id', lid).maybeSingle(); row = data || undefined; }
      if (e.status === 'cancelled') { if (row) await sb.from('ws_items').delete().eq('workspace_id', ws).eq('id', row.id); continue; }
      if (!e.start) continue;
      let due: string, time: string | null = null, endTime: string | null = null, endDue: string | null = null;
      if (e.start.date) { due = e.start.date; const last = addDays(e.end?.date || addDays(due, 1), -1); if (last > due) endDue = last; }
      else { const s = local(e.start.dateTime, tz), en = local(e.end?.dateTime || e.start.dateTime, tz); due = s.date; time = s.time; endTime = en.time; if (en.date > s.date) endDue = en.date; }
      const fields = { title: e.summary || '(bez tytułu)', due, time, endTime, endDue, location: e.location || '', description: (e.description || '').replace(FOOTER, '').trim() };
      if (row) {
        const d = { ...row.data, ...fields, gid: e.id, gcal: cal, kind: 'event' };
        await sb.rpc('gsync_put', { ws, item: row.id, d });
      } else {
        const who = scope === 'personal' ? [owner] : (e.attendees || []).map((a: any) => emails.get((a.email || '').toLowerCase())).filter(Boolean);
        const id = 'g' + await shortHash(cal + '|' + e.id);
        const d = { id, ...fields, kind: 'event', cal: scope, owner: scope === 'personal' ? owner : null, gid: e.id, gcal: cal, fromGoogle: true,
          projectId: 'inbox', sectionId: null, parentId: null, priority: 4, labels: [], comments: [], assignees: [...new Set(who)], completed: false, status: 0,
          order: now + n++, createdAt: Date.parse(e.created || '') || now, createdBy: owner, recurring: null };
        await sb.rpc('gsync_put', { ws, item: id, d });
      }
    }
    page = r.data.nextPageToken;
  } while (page);
  if (!since) { // pełne sprawdzenie: usuń z Listo wydarzenia, których w Google już nie ma (w oknie czasu)
    const lo = new Date(now - 30 * 864e5).toISOString().slice(0, 10), hi = new Date(now + 180 * 864e5).toISOString().slice(0, 10);
    for (const [gid, row] of byGid) if (!seen.has(gid) && row.data.due >= lo && row.data.due <= hi) await sb.from('ws_items').delete().eq('workspace_id', ws).eq('id', row.id);
  }
}
async function pull(full: boolean) {
  const out: any[] = [];
  const { data: works } = await sb.from('ws_gsync').select('*').not('work_cal', 'is', null);
  const { data: links } = await sb.from('ws_gcal_links').select('*');
  const wsIds = [...new Set([...(works || []).map(w => w.workspace_id), ...(links || []).map(l => l.workspace_id)])];
  for (const ws of wsIds) {
    const tz = await tzOf(ws);
    const { data: mem } = await sb.from('ws_members').select('user_id, email').eq('workspace_id', ws);
    const emails = new Map<string, string>((mem || []).filter(m => m.email).map(m => [m.email.toLowerCase(), m.user_id]));
    for (const w of (works || []).filter(x => x.workspace_id === ws)) {
      const since = full || !w.last_sync ? null : new Date(Date.parse(w.last_sync) - 5 * 60000).toISOString(), at = new Date().toISOString();
      try { await pullCal(ws, w.work_cal, 'work', null, since, tz, emails); await sb.from('ws_gsync').update({ last_sync: at, status: 'ok' }).eq('workspace_id', ws); out.push({ ws, work: 'ok' }); }
      catch (e) { await sb.from('ws_gsync').update({ status: String(e.message || e).slice(0, 300) }).eq('workspace_id', ws); out.push({ ws, work: String(e) }); }
    }
    for (const l of (links || []).filter(x => x.workspace_id === ws)) {
      const since = full || !l.last_sync ? null : new Date(Date.parse(l.last_sync) - 5 * 60000).toISOString(), at = new Date().toISOString();
      try { await pullCal(ws, l.cal_id, 'personal', l.user_id, since, tz, emails); await sb.from('ws_gcal_links').update({ last_sync: at, status: 'ok' }).eq('workspace_id', ws).eq('user_id', l.user_id); }
      catch (e) { await sb.from('ws_gcal_links').update({ status: String(e.message || e).slice(0, 300) }).eq('workspace_id', ws).eq('user_id', l.user_id); }
    }
  }
  return out;
}

// ---------- podłączanie kalendarza (z aplikacji) ----------
async function checkAccess(cal: string) {
  const r = await gapi('POST', '/users/me/calendarList', { id: cal });
  if (!r.ok && r.status !== 409) {
    if (r.status === 404 || r.status === 403) return { ok: false, msg: 'Robot nie ma jeszcze dostępu do tego kalendarza. Sprawdź, czy udostępnienie zostało wysłane na adres robota i czy adres kalendarza jest poprawny.' };
    return { ok: false, msg: 'Google: ' + (r.data?.error?.message || r.status) };
  }
  const g = await gapi('GET', `/users/me/calendarList/${enc(cal)}`);
  const role = g.data?.accessRole;
  if (!['writer', 'owner'].includes(role)) return { ok: false, msg: 'Kalendarz jest udostępniony tylko do podglądu. Zmień uprawnienie na „Wprowadzanie zmian w wydarzeniach”.' };
  return { ok: true, name: g.data?.summaryOverride || g.data?.summary || cal };
}
async function pushAll(ws: string, scope: 'work' | 'personal', owner: string | null) {
  const today = new Date().toISOString().slice(0, 10);
  let q = sb.from('ws_items').select('id, data').eq('workspace_id', ws).eq('kind', 'task').eq('data->>kind', 'event').gte('data->>due', today);
  const { data } = await q;
  const list = (data || []).filter(r => scope === 'personal' ? r.data.cal === 'personal' && r.data.owner === owner : r.data.cal !== 'personal');
  let n = 0;
  for (const r of list) { if (!r.data.gid) { try { await push(ws, r.id); n++; } catch { /* dalej */ } } }
  return n;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const op = body.op;
    if (['push', 'delete', 'pull'].includes(op)) {
      const c = await config();
      if (req.headers.get('x-push-secret') !== c.secret) return json({ error: 'forbidden' }, 403);
      if (op === 'push') return json(await push(body.ws, body.id));
      if (op === 'delete') { if (body.gid && body.gcal) await gapi('DELETE', `/calendars/${enc(body.gcal)}/events/${enc(body.gid)}`); return json({ ok: true }); }
      return json(await pull(!!body.full));
    }
    // wywołania z aplikacji – sprawdzamy, kto pyta
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: u } = await sb.auth.getUser(jwt);
    const uid = u?.user?.id; if (!uid) return json({ error: 'Zaloguj się ponownie' }, 401);
    const ws = body.ws;
    const { data: m } = await sb.from('ws_members').select('role').eq('workspace_id', ws).eq('user_id', uid).maybeSingle();
    if (!m) return json({ error: 'Nie należysz do tego zespołu' }, 403);
    const admin = ['owner', 'admin'].includes(m.role);
    if (op === 'status') {
      let robot = null; try { robot = (await config()).sa.client_email; } catch { /* brak klucza */ }
      return json({ robot });
    }
    if (op === 'link') {
      const cal = String(body.cal || '').trim();
      if (!cal) return json({ error: 'Podaj adres kalendarza' }, 400);
      const scope = body.scope === 'work' ? 'work' : 'personal';
      if (scope === 'work' && !admin) return json({ error: 'Kalendarz pracy podłącza administrator' }, 403);
      const a = await checkAccess(cal);
      if (!a.ok) return json({ error: a.msg }, 400);
      if (scope === 'work') await sb.from('ws_gsync').upsert({ workspace_id: ws, work_cal: cal, work_name: a.name, status: 'ok', last_sync: null });
      else await sb.from('ws_gcal_links').upsert({ workspace_id: ws, user_id: uid, cal_id: cal, cal_name: a.name, status: 'ok', last_sync: null });
      const tz = await tzOf(ws);
      const { data: mem } = await sb.from('ws_members').select('user_id, email').eq('workspace_id', ws);
      const emails = new Map<string, string>((mem || []).filter(x => x.email).map(x => [x.email.toLowerCase(), x.user_id]));
      const sent = await pushAll(ws, scope, scope === 'personal' ? uid : null);
      await pullCal(ws, cal, scope, scope === 'personal' ? uid : null, null, tz, emails);
      const at = new Date().toISOString();
      if (scope === 'work') await sb.from('ws_gsync').update({ last_sync: at }).eq('workspace_id', ws); else await sb.from('ws_gcal_links').update({ last_sync: at }).eq('workspace_id', ws).eq('user_id', uid);
      return json({ ok: true, name: a.name, sent });
    }
    if (op === 'unlink') {
      if (body.scope === 'work') { if (!admin) return json({ error: 'Tylko administrator' }, 403); await sb.from('ws_gsync').delete().eq('workspace_id', ws); }
      else await sb.from('ws_gcal_links').delete().eq('workspace_id', ws).eq('user_id', uid);
      return json({ ok: true });
    }
    if (op === 'sync-now') { const r = await pull(false); return json({ ok: true, r }); }
    return json({ error: 'unknown op' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
