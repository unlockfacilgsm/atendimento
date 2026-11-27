# Pendências das fases — concluídas em 27/11/2026

Itens que tinham ficado "para depois" ao longo das 10 fases e não dependiam de nada externo.

## Segurança

- **DNS rebinding fechado**: as conexões para endereços informados pelas empresas (importar página para a IA, provedores de IA,
  webhooks) conferem o IP na hora de conectar, não só antes. Em produção, nome que resolve para rede interna é recusado. Teste automático.
- **zod 3 → 4.6.7**: resolve o último alerta do `npm audit` (agora **0 vulnerabilidades**). A migração revelou uma armadilha do zod 4,
  já corrigida e coberta por teste: `.partial()` aplicava os valores padrão, então um PATCH que mudava só a etapa de uma oportunidade
  zerava o valor dela. Os PATCH agora usam `patchSchema`.

## Chat interno da equipe

- Ícone no topo (com contador de não lidas) abre o chat: **canal Geral** da empresa, **grupos** e **conversas diretas** entre funcionários.
- Editar e apagar a própria mensagem; separação por dia; carregar anteriores.
- Tempo real com destino por pessoa: **mensagem direta só chega a quem participa** (testado pela conexão de tempo real).
- Na conversa com cliente: **"Compartilhar com a equipe"** manda um recado com link para a conversa.

## Atendimento

- **Agendar mensagem** direto do menu da conversa (contato e número já preenchidos).
- **"Digitando…" nos dois sentidos**: o cliente vê "digitando…" no WhatsApp enquanto o atendente escreve; o painel mostra
  "digitando…" / "gravando áudio…" quando o cliente está escrevendo. Limitado para não encher a fila do número; respeita quem pode ver a conversa.

## Chatbots

- Blocos podem ser **arrastados** da paleta para o lugar exato do canvas (o clique continua funcionando).

## Testes

133 no total (4 novos: DNS rebinding, chat da equipe ×2, digitando).
O teste de desempenho passou a usar a mediana de 3 medições e limite de 3 s (típico < 150 ms): no Docker do Windows o disco é
compartilhado e às vezes atrasa tudo por alguns segundos; índice faltando continua sendo pego.

## O que ainda depende do Weverton

Nada mudou aqui — ver o fim de [10-fase10.md](10-fase10.md): servidor e domínio, número de WhatsApp de teste, chave de IA,
nome do produto, preços e gateway de pagamento.

## Ideias que ficam de fora (não estavam no pedido)

- Busca por significado (vetores/pgvector) na base de conhecimento — precisa de um provedor de embeddings (chave).
- Teste A/B de mensagens em campanhas.
- Armazenamento de arquivos em S3 (hoje disco; a interface já permite trocar).
