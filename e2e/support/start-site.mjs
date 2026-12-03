// Serve uma cópia do site Unlock Fácil com TODAS as APIs simuladas (dados fictícios).
// Pasta do site: variável SITE_DIR (padrão: ../../uf_frontend). Nada chega à produção.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.SITE_DIR ?? path.join(here, '../../../uf_frontend'));
const json = f => JSON.parse(readFileSync(path.join(here, '../site', f), 'utf8'));
const now = Date.now(), ago = h => new Date(now - h * 36e5).toISOString(), day = n => ago(24 * n).slice(0, 10);
const N = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));
const long = 'Maria Aparecida dos Santos Oliveira de Albuquerque';

const user = { id: 1, name: 'Cliente Teste', email: 'cliente@exemplo.test', phone: '11900000000', email_verified: false, role: null };
const tags = [{ id: 1, name: 'VIP', color: '#f59e0b', usage: 2 }, { id: 2, name: 'Revendedor', color: '#39d98a', usage: 1 }];
const sectors = [{ id: 1, name: 'Vendas', color: '#ef4444', auto_assign: true, sort_order: 0, members: [{ id: 1, name: 'Admin Teste' }], open: 3 }, { id: 2, name: 'Suporte', color: '#6ea8fe', auto_assign: false, sort_order: 1, members: [], open: 1 }];
const stages = N(3, i => ({ id: i, name: ['Novo', 'Negociando', 'Fechado'][i - 1], color: '#8b93a1', position: i, open: i }));
const perms = { allSectors: true, unsectored: true, stats: true, flow: true, quickReplies: true, campaigns: true };
const convs = N(14, i => ({
  id: i, customer_id: i, phone: `55119000000${String(i).padStart(2, '0')}`, status: ['awaiting_agent', 'human', 'automatic', 'closed'][i % 4], bot_paused: i % 5 === 0, priority: i === 1,
  archived_at: null, stage_id: 1, sector_id: i % 2 + 1, sector_name: sectors[i % 2].name, sector_color: sectors[i % 2].color, assigned_agent: i % 2 ? 1 : null, transfer_reason: null,
  created_at: ago(30), closed_at: i % 4 === 3 ? ago(1) : null, last_message_at: ago(i), customer_name: i === 2 ? long : `Cliente ${i}`, agent_name: i % 2 ? 'Admin Teste' : null, stage_name: 'Novo', stage_color: '#8b93a1',
  last_content: 'Olá, preciso de ajuda com a minha licença', last_direction: 'inbound', last_sender: 'customer', last_media: null, last_media_name: null, last_status: 'received', last_at: ago(i), unread: i % 3, tags: i % 2 ? [tags[0]] : [],
}));
const messages = N(24, i => ({
  id: i, direction: i % 2 ? 'inbound' : 'outbound', sender_type: i % 2 ? 'customer' : i % 4 ? 'agent' : 'bot', sender_id: 1, content: i === 5 ? `https://exemplo.test/${'a'.repeat(140)}` : `Mensagem de teste ${i}`,
  whatsapp_msg_id: `m${i}`, status: i === 8 ? 'failed' : 'read', media_type: null, media_mime: null, media_name: null, has_media: false, media_size: null, reply_to: null, quoted_text: null, created_at: ago(24 - i), metadata: {}, intent_type: null,
}));
const campaign = { id: 1, name: 'Campanha teste', message: 'Olá {{nome}}', status: 'paused', created_at: ago(5), min_delay: 30, max_delay: 60, total: 3, sent: 1, failed: 1, pending: 1, skipped: 0 };
const orders = N(25, i => ({ id: i, order_code: `UF-${1000 + i}`, origin: [null, 'manual', 'whatsapp'][i % 3], buyer_name: i === 2 ? long : `Comprador ${i}`, phone: '11900000000', buyer_email: `c${i}@exemplo.test`, product_name: 'Unlock Tool', plan_id: 'unlocktool-1m', plan_name: '1 mês', amount: 30, amount_cents: 3000, price_cents: 3000,
  status: ['delivered', 'pending', 'paid_no_stock', 'expired'][i % 4], payment_status: 'paid', delivery_status: 'delivered', created_at: ago(i), paid_at: ago(i), delivered_at: ago(i), license_expires_at: ago(-500) }));
const stock = N(18, i => ({ id: i, plan_id: 'unlocktool-1m', tool_id: 'unlocktool', login: `conta${i}`, credentials: `login: conta${i}`, status: ['available', 'sold', 'unavailable', 'reserved'][i % 4], order_id: i % 4 === 1 ? i : null, created_at: ago(i), account_expires_at: ago(-400), order_license_expires_at: ago(-300), last_check_status: 'VALID', last_check_detail: {} }));
const catalog = json('catalog.json'), course = json('course.json');
const plans = catalog.plans.map(p => ({ ...p, enabled: p.checkoutEnabled, validityHours: 720, freeHours: 4, sortOrder: 1 }));
const ev = (type, count, cents) => ({ event_type: type, count, revenue_cents: cents });

const GET = {
  '/api/catalog': () => catalog,
  '/api/course': c => ({ ...course, enrolled: !!c }),
  '/api/auth/me': c => ({ user: c ? user : null }),
  '/api/auth/orders': () => ({ orders }),
  '/api/auth/sessions': () => ({ sessions: [{ user_agent: 'Chrome no Windows', current: true, last_seen_at: ago(0) }] }),
  '/api/activations': () => ({ activations: N(4, i => ({ id: i, tool_id: ['tfmtool', 'borneo', 'amttool', 'tsmtool'][i - 1], product_name: 'Ferramenta', plan_name: '12 meses', variant: i === 2 ? '1pc' : null, price_cents: 9900, badge: i === 1 ? 'Popular' : '', enabled: true })) }),
  '/api/course/content': () => ({ modules: course.modules.map(m => ({ ...m, lessons: m.lessons.map(l => ({ ...l, hasVideo: false })) })), progress: {}, lastLessonId: null, watermark: 'cliente@exemplo.test · #1' }),
  '/api/orders/:id': () => ({ status: 'pending', amount: 30 }),
  '/api/admin/orders': () => ({ orders, totalCount: 25, totalRevenue: 750, pendingDeliveryCount: 6 }),
  '/api/admin/stock': () => ({ stock, plans: plans.map(p => ({ id: p.id, toolId: p.toolId, label: `${p.productName} — ${p.planName}` })) }),
  '/api/admin/plans': () => ({ plans }),
  '/api/admin/checker/status': () => ({ queued: 1, available: 5, valid: 4, unavailable: 4, recycled: 2 }),
  '/api/admin/checker/logs': () => ({ active: 'active', lines: [], checkLines: [], rotateLines: [] }),
  '/api/admin/notifications': () => ({ recent: 2, notifications: N(5, i => ({ id: i, type: 'order', kind: 'order', title: `Venda ${i}`, message: 'Pedido entregue', created_at: ago(i) })) }),
  '/api/admin/rotation-password': () => ({ mode: 'manual', password: 'exemplo-teste', rotatedAt: ago(3) }),
  '/api/admin/activations': () => GET['/api/activations'](),
  '/api/admin/course': () => ({ course: course.course, videoDir: '/videos', modules: course.modules, lessons: course.modules.flatMap(m => m.lessons.map(l => ({ ...l, module_id: m.id, video_ref: '', has_video: false, duration_label: '' }))) }),
  '/api/admin/course/enrollments': () => ({ enrollments: [{ name: 'Aluno Teste', email: 'aluno@exemplo.test', granted_at: ago(9) }] }),
  '/api/admin/backup/status': () => ({ configured: true, discord: true, last: { message: 'ok' }, files: ['backup-1.enc'] }),
  '/api/admin/users': () => ({ users: N(12, i => ({ id: i, name: i === 2 ? long : `Conta ${i}`, email: `conta${i}@exemplo.test`, phone: '11900000000', email_verified: i % 2 === 0, role: [null, 'atendente', 'admin'][i % 3], delivered: 1, orders: 2, last_seen_at: ago(i) })) }),
  '/api/admin/users/:id': () => ({ user: { ...user, created_at: ago(900) }, orders: orders.slice(0, 4), sessions: [{ last_seen_at: ago(1), user_agent: 'Chrome' }] }),
  '/api/admin/expenses': () => ({ categories: ['Servidor', 'Anúncio'], expenses: N(4, i => ({ id: i, date: day(i), amount_cents: 5000 * i, category: i % 2 ? 'Servidor' : 'Anúncio', description: 'Despesa de teste' })) }),
  '/api/admin/discord-dashboard': () => ({
    today: [ev('sale', 2, 6000)], month: [ev('sale', 20, 60000), ev('ad_expense', 3, 9000)], totals: [ev('sale', 99, 300000), ev('ad_expense', 9, 30000)], monthSite: { count: 4 }, currentDay: day(0),
    monthly: N(6, i => ({ month: `2026-${String(i + 6).padStart(2, '0')}`, revenue_cents: 50000 * i, ads_cents: 9000, expenses_cents: 5000, result_cents: 30000 * i, sales: 10 * i, count: 10 * i })),
    daily: N(20, i => ({ day: day(i), ...ev('sale', 2, 6000) })), companyDaily: [{ day: day(2), expenses_cents: 5000 }], byToolMonth: [{ tool: 'Unlock Tool', count: 9, revenue_cents: 40000 }], byTool: [{ tool: 'Unlock Tool', count: 90, revenue_cents: 250000 }],
    bestDays: [{ day: day(3), count: 5, revenue_cents: 15000 }], recentSales: N(5, i => ({ record_id: i, event_type: 'sale', tool: 'Unlock Tool', plan: '1 mês', price_cents: 3000, created_at: ago(i), metadata: {} })), recentExpenses: [{ record_id: 1, price_cents: 3000, metadata: { description: 'Anúncio', date: day(1) } }],
  }),
  '/smart/admin/me': () => ({ id: 1, name: 'Admin Teste', email: 'admin@exemplo.test', role: 'admin', sector_ids: [1], permissions: perms }),
  '/smart/admin/inbox': u => ({ conversations: convs, counts: { open: 10, mine: 5, awaiting: 3, ai: 3, human: 3, priority: 1, unread: 8, closed: 3, archived: 0, all: 14, unread_messages: 9 } }),
  '/smart/admin/inbox/stats': () => ({ days: 30, totals: { total: 14, open: 10, closed: 4, awaiting: 3 }, period: { received: 90, sent: 80, sent_bot: 50, sent_agent: 30, new_conversations: 14 }, handling: { human: 5, ai: 9 }, response: { overall: 60, human: 120, ai: 5, samples: 40 },
    series: N(30, i => ({ day: day(30 - i), conversations: i % 5, received: i, sent_bot: i, sent_human: 2 })), recent: N(5, i => ({ id: i, type: 'closed', actor_type: 'agent', data: {}, created_at: ago(i), conversation_id: i, actor_name: 'Admin Teste', contact: `Cliente ${i}` })) }),
  '/smart/admin/conversations/:id': id => ({ conversation: convs[(Number(id) || 1) - 1] ?? convs[0], customer: { id: 1, phone: '5511900000001', name: 'Cliente 1', email: null, jid: null, first_seen_at: ago(900), last_seen_at: ago(1) },
    notes: [{ id: 1, body: 'Observação de teste', created_at: ago(2), conversation_id: 1, author_name: 'Admin Teste' }], events: [{ id: 1, type: 'assigned', actor_type: 'agent', data: {}, created_at: ago(3), actor_name: 'Admin Teste' }], history: [{ id: 1, status: 'human', created_at: ago(30), closed_at: null, last_message_at: ago(1), messages: 24 }], orders: orders.slice(0, 3), stats: { received: 12, sent: 12 } }),
  '/smart/admin/conversations/:id/messages': (_, q) => (q.has('after') || q.has('before') ? { messages: [], hasMore: false } : { messages, hasMore: false }),
  '/smart/admin/agents': () => [{ id: 1, name: 'Admin Teste', email: 'admin@exemplo.test', role: 'admin', permissions: perms, sector_ids: [1], open: 3 }, { id: 2, name: 'Atendente Teste', email: 'at@exemplo.test', role: 'attendant', permissions: { ...perms, flow: false }, sector_ids: [2], open: 1 }],
  '/smart/admin/settings': () => ({ autoReply: true, mode: 'regras', providers: [], instructions: '', replyDelaySeconds: 3, humanTyping: true, botSignature: 'Robô' }),
  '/smart/admin/tags': () => tags, '/smart/admin/stages': () => stages, '/smart/admin/sectors': () => sectors,
  '/smart/admin/orders': () => orders, '/smart/admin/whatsapp/status': () => ({ status: 'open', qr: null, connectedAs: '5511900000000', since: ago(5) }),
  '/smart/admin/catalog': () => plans.map(p => ({ id: p.id, toolId: p.toolId, productName: p.productName, planName: p.planName, priceCents: p.price * 100, validityHours: 720, freeHours: 4, enabled: true })),
  '/smart/admin/quick-replies': () => ({ quickReplies: N(5, i => ({ id: `q${i}`, shortcut: `atalho${i}`, message: 'Olá! Como posso ajudar?', keywords: [], updatedAt: ago(i), source: 'painel', media: null })) }),
  '/smart/admin/knowledge': () => N(4, i => ({ id: i, kind: 'faq', title: `Pergunta ${i}`, content: 'Resposta de teste', keywords: 'teste', enabled: true, uses: i, questions: [], answers: [] })),
  '/smart/admin/flow': () => { const flow = { version: 1, enabled: true, nodes: [{ id: 'inicio', type: 'start', x: 60, y: 140, data: { title: 'Cliente envia mensagem', trigger: 'any', value: '', hours: 12 } }, { id: 'robo', type: 'robot', x: 420, y: 140, data: { mode: 'auto', text: '' } }], edges: [{ from: 'inicio', port: 'next', to: 'robo' }] }; return { flow, defaultFlow: flow }; },
  '/smart/admin/campaigns': () => ({ campaigns: [campaign] }),
  '/smart/admin/campaigns/:id': () => ({ ...campaign, recipients: N(3, i => ({ id: i, customer_id: i, name: `Cliente ${i}`, phone: '5511900000001', status: ['sent', 'failed', 'pending'][i - 1], error: null, sent_at: null, conversation_id: i })) }),
  '/smart/admin/push/key': () => ({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' }),
  '/smart/admin/conversations/:id/manual-sale': () => ({ plans: plans.map(p => ({ id: p.id, label: p.planName, priceCents: 3000 })), customer: {} }),
};
const POST = {
  '/api/admin/login': { token: 'teste' }, '/api/staff/token': { token: 'teste' }, '/api/auth/login': { user: { ...user, role: 'admin' } }, '/api/auth/register': { user },
  '/api/orders': { orderToken: 'tok', orderCode: 'UF-1', pixCode: '000201-PIX-FICTICIO', qrCodeDataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' },
  '/smart/admin/campaigns/audience': { customers: N(6, i => ({ id: i, name: `Cliente ${i}`, phone: `551190000000${i}` })) },
};
const match = (map, p) => { for (const k of Object.keys(map).sort((a, b) => a.includes(':') - b.includes(':'))) { const m = new RegExp(`^${k.replace(/:id/g, '([^/]+)')}$`).exec(p); if (m) return [map[k], m[1]]; } return []; };
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', woff2: 'font/woff2', ico: 'image/x-icon', mp3: 'audio/mpeg' };

createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), p = decodeURIComponent(u.pathname), logged = /uf_teste=1/.test(req.headers.cookie ?? '');
  const send = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (p === '/smart/admin/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('retry: 60000\n\n'); return; }
  if (/^\/(api|smart)\//.test(p)) {
    req.resume();
    if (req.method !== 'GET') return send(200, match(POST, p)[0] ?? { ok: true });
    if (p.endsWith('/avatar')) { res.writeHead(204); return res.end(); }
    const [fn, id] = match(GET, p);
    if (!fn) return send(501, { error: `sem simulação para ${p}` });   // aparece como falha nos testes
    return send(200, fn(p.startsWith('/smart') || id ? id : logged, u.searchParams));
  }
  const file = [p === '/' ? '/index.html' : p, `${p}.html`].map(f => path.join(root, f)).find(f => f.startsWith(root) && existsSync(f) && path.extname(f));
  if (!file) { res.writeHead(404, { 'content-type': MIME.html }); return res.end(readFileSync(path.join(root, '404.html'))); }
  res.writeHead(200, { 'content-type': MIME[path.extname(file).slice(1)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'service-worker-allowed': '/' });
  res.end(readFileSync(file));
}).listen(5291, '127.0.0.1', () => console.log(`site de ${root}`));
