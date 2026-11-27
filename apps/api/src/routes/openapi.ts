import { API_SCOPES, WEBHOOK_EVENTS } from '@plataforma/shared';

// Documento OpenAPI da API pública (v1). Servido em /api/v1/openapi.json e na tela /api/v1/docs.

const err = { $ref: '#/components/schemas/Error' };
const json = (schema: object) => ({ content: { 'application/json': { schema } } });
const ok = (schema: object, description = 'OK') => ({ description, ...json(schema) });
const errors = {
  400: { description: 'Requisição inválida', ...json(err) },
  401: { description: 'Token ausente, inválido, revogado ou expirado', ...json(err) },
  402: { description: 'Plano sem API ou limite do plano atingido', ...json(err) },
  403: { description: 'Token sem o escopo necessário / empresa suspensa', ...json(err) },
  404: { description: 'Não encontrado', ...json(err) },
  429: { description: 'Limite de 600 requisições por minuto', ...json(err) },
};
const page = [
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
  { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
];
const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const scope = (s: keyof typeof API_SCOPES) => `**Escopo:** \`${s}\``;

const ContactInput = {
  type: 'object',
  properties: {
    name: { type: 'string', nullable: true }, lastName: { type: 'string', nullable: true }, email: { type: 'string', format: 'email', nullable: true },
    company: { type: 'string', nullable: true }, city: { type: 'string', nullable: true }, state: { type: 'string', nullable: true },
    customFields: { type: 'object', additionalProperties: true, description: 'Chaves dos campos personalizados criados no painel.' },
    optOut: { type: 'boolean', description: 'true = não quer receber campanhas.' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Nomes das etiquetas a adicionar (criadas se não existirem).' },
    removeTags: { type: 'array', items: { type: 'string' } },
  },
};

export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'API da plataforma de atendimento',
    version: '1.0.0',
    description: [
      'API REST para integrar seu sistema (loja, ERP, site) com o atendimento por WhatsApp.',
      '',
      '**Autenticação:** crie um token em *Integrações → Tokens da API* e envie `Authorization: Bearer pk_...`. Cada token tem escopos.',
      '',
      '**Webhooks:** cadastre uma URL em *Integrações → Webhooks* para receber eventos. Cada entrega é um `POST` JSON com os cabeçalhos',
      '`X-Webhook-Event`, `X-Webhook-Id` (único por evento — use para ignorar repetições), `X-Webhook-Timestamp` e',
      '`X-Webhook-Signature: v1=<hex>`, onde `<hex>` é o HMAC-SHA256 de `"<timestamp>.<corpo>"` com o segredo do webhook.',
      'Responda 2xx em até 10 s; sem isso, há novas tentativas em 1 min, 5 min, 30 min, 2 h e 6 h.',
      '',
      `Eventos: ${Object.entries(WEBHOOK_EVENTS).map(([k, v]) => `\`${k}\` (${v})`).join(', ')}.`,
    ].join('\n'),
  },
  servers: [{ url: '/' }],
  security: [{ bearer: [] }],
  tags: [{ name: 'Conta' }, { name: 'Contatos' }, { name: 'Mensagens' }, { name: 'Conversas' }, { name: 'CRM' }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'pk_...' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } } },
      Contact: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' }, name: { type: 'string', nullable: true }, lastName: { type: 'string', nullable: true },
          whatsappName: { type: 'string', nullable: true }, phone: { type: 'string', nullable: true, example: '5511988887777' },
          email: { type: 'string', nullable: true }, company: { type: 'string', nullable: true }, city: { type: 'string', nullable: true },
          state: { type: 'string', nullable: true }, source: { type: 'string' }, customFields: { type: 'object' }, tags: { type: 'array', items: { type: 'string' } },
          optOut: { type: 'boolean' }, ownerUserId: { type: 'string', nullable: true }, createdAt: { type: 'string', format: 'date-time' },
        },
      },
      ContactInput,
      Deal: {
        type: 'object',
        properties: {
          deal: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, value: { type: 'number' }, status: { type: 'string', enum: ['open', 'won', 'lost'] }, pipeline: { type: 'object' }, stage: { type: 'object' } } },
          contact: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, phone: { type: 'string' } } },
        },
      },
    },
  },
  paths: {
    '/api/v1/me': { get: { tags: ['Conta'], summary: 'Empresa, token e números de WhatsApp', responses: { 200: ok({ type: 'object' }), 401: errors[401] } } },
    '/api/v1/contacts': {
      get: {
        tags: ['Contatos'], summary: 'Listar contatos', description: scope('contacts:read'),
        parameters: [...page, { name: 'phone', in: 'query', schema: { type: 'string' } }, { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Nome ou e-mail' },
          { name: 'tag', in: 'query', schema: { type: 'string' } }, { name: 'updatedSince', in: 'query', schema: { type: 'string', format: 'date-time' } }],
        responses: { 200: ok({ type: 'object', properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Contact' } }, total: { type: 'integer' } } }), 401: errors[401], 403: errors[403] },
      },
      post: {
        tags: ['Contatos'], summary: 'Criar ou atualizar pelo telefone', description: `${scope('contacts:write')}. Idempotente: se o telefone já existe, atualiza (200); senão cria (201).`,
        requestBody: { required: true, ...json({ allOf: [{ $ref: '#/components/schemas/ContactInput' }, { type: 'object', required: ['phone'], properties: { phone: { type: 'string', example: '5511988887777' } } }] }) },
        responses: { 200: ok({ $ref: '#/components/schemas/Contact' }, 'Atualizado'), 201: ok({ $ref: '#/components/schemas/Contact' }, 'Criado'), 400: errors[400], 403: errors[403] },
      },
    },
    '/api/v1/contacts/{id}': {
      get: { tags: ['Contatos'], summary: 'Ver contato', description: scope('contacts:read'), parameters: [id], responses: { 200: ok({ $ref: '#/components/schemas/Contact' }), 404: errors[404] } },
      patch: { tags: ['Contatos'], summary: 'Editar contato', description: scope('contacts:write'), parameters: [id], requestBody: { required: true, ...json({ $ref: '#/components/schemas/ContactInput' }) }, responses: { 200: ok({ $ref: '#/components/schemas/Contact' }), 404: errors[404] } },
    },
    '/api/v1/messages': {
      post: {
        tags: ['Mensagens'], summary: 'Enviar mensagem de texto pelo WhatsApp',
        description: `${scope('messages:send')}. A mensagem entra na fila do número (resposta 202). Se o contato não existir, é criado. Use \`marketing: true\` em mensagens promocionais: quem se descadastrou é recusado (409). Conta no limite de mensagens do plano.`,
        requestBody: { required: true, ...json({ type: 'object', required: ['text'], properties: { to: { type: 'string', example: '5511988887777' }, contactId: { type: 'string', format: 'uuid' }, text: { type: 'string', maxLength: 4096 }, connectionId: { type: 'string', format: 'uuid' }, marketing: { type: 'boolean', default: false } } }) },
        responses: { 202: ok({ type: 'object', properties: { id: { type: 'string' }, conversationId: { type: 'string' }, contactId: { type: 'string' }, status: { type: 'string', example: 'queued' } } }, 'Na fila'), 400: errors[400], 402: errors[402], 409: { description: 'Contato descadastrado', ...json(err) } },
      },
    },
    '/api/v1/messages/{id}': { get: { tags: ['Mensagens'], summary: 'Situação da mensagem (queued, sent, delivered, read, failed)', description: scope('conversations:read'), parameters: [id], responses: { 200: ok({ type: 'object' }), 404: errors[404] } } },
    '/api/v1/conversations': {
      get: { tags: ['Conversas'], summary: 'Listar conversas', description: scope('conversations:read'), parameters: [...page, { name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } }, { name: 'contactId', in: 'query', schema: { type: 'string' } }, { name: 'updatedSince', in: 'query', schema: { type: 'string', format: 'date-time' } }], responses: { 200: ok({ type: 'object' }) } },
    },
    '/api/v1/conversations/{id}/messages': { get: { tags: ['Conversas'], summary: 'Mensagens da conversa (mais antigas primeiro)', description: scope('conversations:read'), parameters: [id, ...page], responses: { 200: ok({ type: 'object' }), 404: errors[404] } } },
    '/api/v1/pipelines': { get: { tags: ['CRM'], summary: 'Pipelines e etapas', description: scope('crm:read'), responses: { 200: ok({ type: 'object' }) } } },
    '/api/v1/deals': {
      get: { tags: ['CRM'], summary: 'Listar oportunidades', description: scope('crm:read'), parameters: [...page, { name: 'pipelineId', in: 'query', schema: { type: 'string' } }, { name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'won', 'lost'] } }, { name: 'contactId', in: 'query', schema: { type: 'string' } }], responses: { 200: ok({ type: 'object' }) } },
      post: { tags: ['CRM'], summary: 'Criar oportunidade', description: `${scope('crm:write')}. Sem pipeline/etapa: primeiro pipeline, primeira etapa aberta. Roda a automação da etapa.`, requestBody: { required: true, ...json({ type: 'object', required: ['title'], properties: { title: { type: 'string' }, value: { type: 'number', description: 'Em reais' }, product: { type: 'string' }, contactId: { type: 'string' }, phone: { type: 'string' }, pipelineId: { type: 'string' }, stageId: { type: 'string' } } }) }, responses: { 201: ok({ $ref: '#/components/schemas/Deal' }, 'Criada'), 400: errors[400] } },
    },
    '/api/v1/deals/{id}': { patch: { tags: ['CRM'], summary: 'Mudar etapa, título ou valor', description: scope('crm:write'), parameters: [id], requestBody: { required: true, ...json({ type: 'object', properties: { stageId: { type: 'string' }, title: { type: 'string' }, value: { type: 'number' } } }) }, responses: { 200: ok({ $ref: '#/components/schemas/Deal' }), 404: errors[404] } } },
  },
};
