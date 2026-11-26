# Fase 3 — Integração WhatsApp (concluída em 26/11/2026)

## Tecnologia

A mesma da integração auditada: **@whiskeysockets/baileys 7.0.0-rc14** (versão fixada, conexão por QR Code, sem a
API oficial da Meta). Verificado contra o servidor real do WhatsApp: o QR é gerado (`npm run check-baileys -w @plataforma/api`,
que não vincula nenhum aparelho).

O que mudou em relação à integração antiga, sem trocar de biblioteca:
- **Sessão no PostgreSQL, cifrada** (AES-256-GCM, presa à conexão), em vez de arquivos no disco. Uma por número.
- **Vários números, várias empresas**: cada número é uma sessão independente.
- **Worker separado da API** (`npm run worker`): reiniciar a API não derruba o WhatsApp.

## Arquitetura

```
Painel ──HTTP──> API ──(fila BullMQ por número)──> Worker WhatsApp ──Baileys──> WhatsApp
   ▲               │                                   │
   └──Socket.IO────┴────────── Redis (eventos) ◄───────┘ grava mensagens/status no Postgres
```

- **Lease (aluguel) por número**: cada número roda em um único worker; se o worker cair, outro assume em até 45 s.
  Dá para rodar vários workers (escala horizontal).
- **Fila de envio por número**: ordem preservada; um número com problema não atrasa outros nem outras empresas.
  Até 6 tentativas com espera crescente; depois marca "falhou" e o atendente pode reenviar.
- **Idempotência**: a mesma mensagem do WhatsApp nunca é gravada duas vezes (índice único por número + id).
  O id de envio é gravado antes de enviar, então o "eco" da própria mensagem é reconhecido.
- **Mensagens com a conexão caída**: as que chegam atrasadas (até 30 min) são processadas e marcadas.
  As enviadas enquanto o número está desconectado ficam na fila e saem quando ele volta.
- **Empresa suspensa**: os números dela param automaticamente.

## O que funciona

- **Configurações → WhatsApp**: adicionar número (limite do plano), QR ao vivo, conectar, desconectar (mantém o vínculo),
  desvincular (exige novo QR), renomear, excluir (mantém o histórico) e histórico de eventos da conexão.
- **Atendimento** (versão básica): lista de conversas em tempo real com não lidas, busca por nome, telefone e **conteúdo**
  das mensagens; chat com texto, emojis, formatação do WhatsApp (*negrito* _itálico_ ~riscado~), links,
  resposta citada, envio de arquivos (botão, arrastar ou colar; até 16 MB), imagens, vídeos, áudios e documentos;
  status (na fila, enviada, entregue, lida, falhou) com **reenviar**; identificação de quem enviou
  (atendente, celular, automação do aparelho); nova conversa para um número; aviso de WhatsApp desconectado.
- **Contatos**: criados automaticamente; quem chega pelo identificador LID e depois com telefone continua o mesmo contato.
- **Mídia**: guardada por empresa; acesso só por link assinado temporário (6 h) preso à empresa e ao arquivo.
- **Tempo real**: Socket.IO autenticado; cada pessoa só recebe eventos da própria empresa; sessão revogada cai em até 1 min.

## Testes (54 no total, 17 novos)

Conexão (QR → conectado, eventos), sessão cifrada e inacessível ao papel da aplicação, limite de números, desvincular
pelo painel e pelo celular, recebimento com duplicata, LID → telefone, envio com todo o ciclo de status, eco ignorado,
mensagem do celular, resposta citada, envio offline que sai ao reconectar, nova conversa, mídia recebida (link
adulterado e de outra empresa recusados), envio de arquivo, isolamento total entre empresas, busca e tempo real
(evento só para a empresa certa; token inválido recusado).

Os testes usam o **simulador** (`WA_DRIVER=simulator`): mesmo gerenciador, mesma fila, mesmo banco; só a ponta do
WhatsApp é simulada. Em desenvolvimento, a aba WhatsApp mostra botões "Simular leitura" e "Simular mensagem".
Em produção o simulador é proibido (o servidor não sobe).

## Limitações conhecidas (da conexão não oficial)

- Botões e listas interativas não funcionam de forma confiável: os menus serão em texto numerado.
- "Lida" depende da configuração de privacidade do cliente.
- Ainda não enviamos a confirmação de leitura para o cliente (os dois tiques azuis do lado dele) nem o "digitando…": Fase 4.
- Foto de perfil: o campo existe; a busca automática da foto entra na Fase 4.
- Grupos, status e canais são ignorados (fora do escopo de atendimento).

## Validação com número real (pendente, depende de você)

1. Em `apps/api/.env`, `WA_DRIVER=baileys`.
2. `npm run dev:api` e `npm run worker -w @plataforma/api`.
3. Configurações → WhatsApp → Adicionar número → ler o QR com o celular de **teste**.

Não use o número que já está conectado em outro sistema: os dois responderiam ao mesmo tempo.

## O que ficou para a Fase 4

Atribuição, estados robô/humano/aguardando, transferências, departamentos, filtros por aba, notas internas,
respostas rápidas, prioridade, finalizar/reabrir e visibilidade por permissão (hoje quem tem "visualizar conversas" vê todas).
