// Коннектор «Мои дела» для Claude: remote MCP-сервер на Cloudflare Workers.
// Один файл, без зависимостей: можно вставить прямо в редактор воркера в панели Cloudflare.
//
// Секреты (Cloudflare → воркер → Settings → Variables and Secrets):
//   FIREBASE_URL   https://….firebasedatabase.app   (без слеша в конце)
//   LIST_ID        id списка (часть кода подключения после «|»)
//   CONNECTOR_KEY  длинная случайная строка; адрес коннектора: https://<воркер>/mcp/<CONNECTOR_KEY>
// Необязательно (обычная переменная): TIMEZONE, по умолчанию Europe/Lisbon.
//
// Воркер НИКОГДА не пишет в /lists/<id> — только дописывает в /inbox/<id>.
// Сайт забирает входящие при синхронизации, вливает в список и чистит inbox.

const SERVER = { name: 'todo-karina', version: '1.0.0' };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const CADENCES = ['now', 'daily', 'semiweekly', 'weekly', 'biweekly'];
const CAD_RU = { now: 'сразу снова', daily: 'каждый день', semiweekly: 'неск. раз в неделю', weekly: 'раз в неделю', biweekly: 'раз в 2 недели' };

const INSTRUCTIONS =
  'Трекер дел Карины. Перед add_tasks вызови get_categories и раскладывай по существующим категориям. ' +
  'Сначала покажи карточки и дождись подтверждения, потом вызывай add_tasks. ' +
  'Дела появятся в трекере, когда он откроется на телефоне или ноутбуке.';

const TOOLS = [
  {
    name: 'get_categories',
    title: 'Категории',
    description: 'Список категорий трекера. Вызывай перед add_tasks, чтобы раскладывать дела по существующим категориям.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_tasks',
    title: 'Добавить дела',
    description:
      'Добавить дела в трекер. Вызывай только после того, как пользователь подтвердил список. ' +
      'Текст короткий, с маленькой буквы, без точки; подробности — в note.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Само дело, коротко' },
              category: { type: 'string', description: 'Название категории из get_categories (без учёта регистра). Можно не указывать.' },
              note: { type: 'string', description: 'Заметка: подробности, куда, кому' },
              important: { type: 'boolean', description: 'Важное (★)' },
              today: { type: 'boolean', description: 'На сегодня (☀)' },
              cadence: { type: 'string', enum: CADENCES, description: 'Регулярное дело: now — сразу снова, daily, semiweekly — неск. раз в неделю, weekly, biweekly' },
            },
            required: ['text'],
            additionalProperties: false,
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    title: 'Показать дела',
    description: 'Дела из трекера. filter: today — на сегодня, important — важные, recurring — регулярные, active — все активные (по умолчанию).',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['today', 'important', 'recurring', 'active'] },
        category: { type: 'string', description: 'Только эта категория (необязательно)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'complete_task',
    title: 'Отметить сделанным',
    description: 'Отметить дело выполненным по id из list_tasks. Применится, когда трекер откроется.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'set_today',
    title: 'На сегодня',
    description: 'Поставить дело на сегодня (today: true) или убрать из «Сегодня» (today: false) по id из list_tasks.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, today: { type: 'boolean', default: true } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

// ---------- Firebase ----------
function db(env) {
  const base = String(env.FIREBASE_URL || '').trim().replace(/\/+$/, '');
  const id = encodeURIComponent(String(env.LIST_ID || '').trim());
  if (!base || !id) throw new Error('Воркер не настроен: нет FIREBASE_URL или LIST_ID');
  const call = async (path, init) => {
    const r = await fetch(base + path + '.json', init);
    if (!r.ok) throw new Error('База ответила ' + r.status);
    return r.json();
  };
  return {
    list: () => call('/lists/' + id),
    cats: () => call('/lists/' + id + '/cats'),
    inbox: () => call('/inbox/' + id),
    push: (entry) => call('/inbox/' + id, { method: 'POST', body: JSON.stringify(entry) }),
  };
}
const asArray = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []).filter(Boolean);

// Тот же формат, что new Date().toDateString() на сайте, но в часовом поясе Карины
function todayKey(env) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: env.TIMEZONE || 'Europe/Lisbon', weekday: 'short', month: 'short', day: '2-digit', year: 'numeric' })
    .formatToParts(new Date())
    .forEach((x) => (p[x.type] = x.value));
  return `${p.weekday} ${p.month} ${p.day} ${p.year}`;
}

const clean = (s, max) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);

// ---------- Инструменты ----------
async function callTool(name, args, env) {
  const d = db(env);
  args = args || {};

  if (name === 'get_categories') {
    const cats = asArray(await d.cats());
    if (!cats.length) return 'Категорий пока нет.';
    return 'Категории: ' + cats.map((c) => c.name).join(', ');
  }

  if (name === 'add_tasks') {
    const list = Array.isArray(args.tasks) ? args.tasks.slice(0, 50) : [];
    const today = todayKey(env);
    const cats = asArray(await d.cats().catch(() => []));
    const added = [];
    for (const t of list) {
      const text = clean(t && t.text, 200);
      if (!text) continue;
      let cat = clean(t.category, 24) || null;
      const known = cat && cats.find((c) => String(c.name).toLowerCase() === cat.toLowerCase());
      if (known) cat = known.name;
      const entry = {
        kind: 'task',
        text,
        note: clean(t.note, 120),
        cat,
        important: !!t.important,
        today: t.today ? today : null,
        cadence: CADENCES.includes(t.cadence) ? t.cadence : null,
        addedAt: Date.now(),
      };
      await d.push(entry); // POST: у каждого свой ключ, по порядку
      added.push(entry.text + (cat ? ' · ' + cat + (known ? '' : ' (новая категория)') : ''));
    }
    if (!added.length) throw new Error('Нечего добавлять: у всех дел пустой текст');
    return `Добавлено ${added.length}:\n` + added.map((s) => '• ' + s).join('\n') +
      '\nПоявятся в трекере, как только он откроется.';
  }

  if (name === 'list_tasks') {
    const filter = args.filter || 'active';
    const [doc, inbox] = await Promise.all([d.list(), d.inbox().catch(() => null)]);
    const cats = asArray(doc && doc.cats);
    const catName = (id) => (cats.find((c) => c.id === id) || {}).name || '';
    const now = Date.now();
    const today = todayKey(env);
    const onlyCat = args.category ? String(args.category).toLowerCase() : null;
    let tasks = asArray(doc && doc.tasks).filter((t) => !t.done && (!t.wakeAt || t.wakeAt <= now || filter === 'recurring'));
    if (onlyCat) tasks = tasks.filter((t) => catName(t.cat).toLowerCase() === onlyCat);
    if (filter === 'today') tasks = tasks.filter((t) => t.today === today);
    if (filter === 'important') tasks = tasks.filter((t) => t.important);
    if (filter === 'recurring') tasks = tasks.filter((t) => t.recurring);
    tasks.sort((a, b) => (b.important ? 1 : 0) - (a.important ? 1 : 0));

    const line = (t, c) => {
      const bits = [t.text];
      if (c) bits.push(c);
      const flags = [t.important && '★', t.today === today && '☀', t.recurring && '🔁 ' + (CAD_RU[t.cadence] || 'повторяется'),
        t.wakeAt && t.wakeAt > now && '💤 спит'].filter(Boolean);
      if (flags.length) bits.push(flags.join(' '));
      if (t.note) bits.push('заметка: ' + t.note);
      return bits.join(' · ');
    };
    const out = tasks.map((t) => `[${t.id}] ` + line(t, catName(t.cat)));

    // Ещё не забранные сайтом входящие тоже показываем
    const pending = Object.values(inbox || {}).filter((e) => e && e.kind === 'task')
      .filter((e) => !onlyCat || String(e.cat || '').toLowerCase() === onlyCat)
      .filter((e) => filter === 'today' ? e.today === today : filter === 'important' ? e.important : filter === 'recurring' ? e.cadence : true)
      .map((e) => '[ждёт синхронизации] ' + line({ ...e, recurring: !!e.cadence }, e.cat));

    const all = out.concat(pending);
    const title = { today: 'На сегодня', important: 'Важные', recurring: 'Регулярные', active: 'Активные' }[filter] || 'Дела';
    if (!all.length) return title + ': пусто.';
    return `${title} (${all.length}):\n` + all.join('\n');
  }

  if (name === 'complete_task' || name === 'set_today') {
    const id = clean(args.id, 80);
    if (!id) throw new Error('Нужен id дела из list_tasks');
    const doc = await d.list();
    const t = asArray(doc && doc.tasks).find((x) => x.id === id);
    if (!t) throw new Error('Нет дела с таким id. Сначала вызови list_tasks.');
    if (name === 'complete_task') {
      await d.push({ kind: 'op', op: 'complete', id, addedAt: Date.now() });
      return `Отмечу «${t.text}» выполненным — применится, когда трекер откроется.`;
    }
    const on = args.today !== false;
    await d.push({ kind: 'op', op: 'today', id, today: on ? todayKey(env) : null, addedAt: Date.now() });
    return on ? `«${t.text}» — на сегодня ☀` : `«${t.text}» убрано из «Сегодня».`;
  }

  throw new Error('Неизвестный инструмент: ' + name);
}

// ---------- MCP (Streamable HTTP, без сессий, ответы JSON) ----------
async function handleRpc(msg, env) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: isNotification ? null : id, error: { code, message } });

  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return err(-32600, 'Invalid Request');
  if (isNotification) return null; // notifications/initialized и т.п.

  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOLS.some((t) => t.name === name)) return err(-32602, 'Неизвестный инструмент: ' + name);
      try {
        const text = await callTool(name, params.arguments, env);
        return ok({ content: [{ type: 'text', text }] });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: 'Ошибка: ' + (e && e.message ? e.message : e) }], isError: true });
      }
    }
    default:
      return err(-32601, 'Method not found: ' + method);
  }
}

function sameSecret(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = env.CONNECTOR_KEY;

    // Ключ — в адресе (/mcp/<ключ>) или в заголовке X-Todo-Key (тогда адрес /mcp)
    const m = url.pathname.match(/^\/mcp(?:\/([^/]+))?\/?$/);
    const authed = !!m && !!key && (sameSecret(m[1] && decodeURIComponent(m[1]), key) || (!m[1] && sameSecret(request.headers.get('x-todo-key'), key)));
    if (!authed) return new Response('Not found', { status: 404 });

    if (request.method === 'GET') {
      // MCP-клиент просит SSE-поток — у нас его нет, это нормально по спецификации
      if ((request.headers.get('accept') || '').includes('text/event-stream')) return new Response(null, { status: 405, headers: { allow: 'POST' } });
      // Проверка из браузера: открыть адрес коннектора и увидеть, что всё настроено
      try {
        const cats = asArray(await db(env).cats());
        return new Response(`Коннектор работает ✓\nБаза на связи, категорий: ${cats.length}\nСегодня: ${todayKey(env)}`, {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      } catch (e) {
        return new Response('Коннектор запущен, но база не отвечает: ' + e.message, { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
    }
    if (request.method === 'DELETE') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });

    let body;
    try { body = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }

    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleRpc(m, env)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const out = await handleRpc(body, env);
    return out ? json(out) : new Response(null, { status: 202 });
  },
};
