# Fase 7 — Agentes de IA (concluída em 26/11/2026)

## Menu Inteligência Artificial

- **Agentes**: nome, descrição, personalidade, tom de voz, idioma, objetivo, instruções, o que nunca fazer, provedor e modelo,
  criatividade (temperatura), tamanho máximo da resposta, limite de respostas por conversa, espera para agrupar mensagens seguidas,
  horário (sempre / só dentro / só fora do horário), números de WhatsApp, "assumir conversas novas", bases de conhecimento e
  regras de transferência (palavras que pedem atendente, mensagem, departamento ou atendente específico, o que fazer quando não sabe).
- **Testar**: conversa de teste dentro do editor, com as alterações ainda não salvas. Mostra modelo, tempo, tokens, a ação que a IA tomaria
  (transferir, encerrar) e quais documentos da base foram usados. Não envia nada pelo WhatsApp.
- **Base de conhecimento**: textos, perguntas e respostas, arquivos (PDF, DOCX, TXT, MD, CSV, HTML, até 10 MB) e páginas de site
  (o texto é copiado na importação). O texto extraído pode ser corrigido. Tudo vira trechos pesquisáveis, com busca em português
  que ignora acentos. "Testar a busca" mostra o que o agente receberia para uma pergunta.
- **Provedores**: cada empresa usa a própria chave e paga direto ao provedor:
  Google Gemini (tem camada gratuita), compatível com OpenAI (Groq — camada gratuita —, OpenRouter, OpenAI, Ollama) e Anthropic Claude
  (SDK oficial). "Testar conexão" valida a chave. Fora de produção há o provedor **Teste** (respostas simuladas, sem IA real).
- **Consumo**: tokens do mês e o limite do plano, gráfico de 30 dias, tabela por agente (respostas, transferências, erros, tempo médio)
  e erros recentes.

## No atendimento

- Quem coloca a IA numa conversa: o bloco **Transferir para agente de IA** do chatbot (agora liberado), o atendente em "Devolver à automação",
  ou o agente com "assumir conversas novas" quando nenhum chatbot começa.
- Antes de cada resposta o agente busca na base. As regras do prompt proíbem inventar preços, prazos e políticas, e tratam o conteúdo da base
  e as mensagens do cliente como informação, não como ordem.
- A resposta vem em formato estruturado (texto + ação `none` / `transfer` / `close`). Com Claude, o formato é garantido pela API
  (structured outputs), e os modelos Opus 5.5, Sonnet 5.5 e Fable 5.2 usam o modo de reserva do servidor: se o modelo recusar, outro responde.
- Mensagens seguidas do cliente viram uma resposta só. Se o cliente escreve enquanto a IA "pensa", a resposta é descartada e refeita com tudo.
- Mensagens da IA aparecem como "IA · nome do agente"; a conversa mostra "IA: nome"; a linha do tempo registra início, transferência e erros.
- **A IA passa para as pessoas** quando: o cliente usa uma palavra de transferência (na hora, sem chamar a IA), a IA decide transferir,
  não há informação (se configurado), acaba o limite de respostas da conversa, o agente está fora do horário ou desativado, acabam os tokens
  do plano, o modelo recusa, ou o provedor falha (até 3 tentativas para falhas temporárias). O cliente nunca fica sem resposta.
- Quando um atendente assume, transfere ou responde pelo celular, a IA para naquela conversa.

## Segurança

- Chaves cifradas (AES-256-GCM, amarradas à empresa e ao provedor). A tela mostra só os 4 últimos caracteres e a API nunca devolve a chave.
- Páginas importadas e endereços de provedor passam por proteção contra SSRF: bloqueia localhost, redes privadas, link-local/metadados de nuvem,
  credenciais na URL e redirecionamentos para dentro. Em produção, Ollama local só com `AI_ALLOW_PRIVATE_URLS=1`.
  Limitação conhecida: o nome é resolvido de novo na hora da conexão (DNS rebinding); para importar páginas em produção vale rodar atrás de um
  proxy de saída sem acesso à rede interna.
- Plano: recurso "IA", limite de agentes e de tokens por mês, conferidos no servidor (o testador também conta).
- Todas as tabelas novas com RLS forçado; testes confirmam que outra empresa não lê, não pesquisa e não usa a base de conhecimento.

## Testes (105 no total, 13 novos)

Leitura da resposta estruturada, palavras de transferência, divisão em trechos, bloqueio de SSRF, conteúdo do prompt; plano sem IA;
chave cifrada e nunca devolvida; base de conhecimento com busca sem acento e isolamento entre empresas; limite de agentes e testador;
de ponta a ponta pelo WhatsApp simulado: agente assume conversa nova, responde com a base, agrupa mensagens, transfere por palavra-chave
e para de responder; atendente passa para a IA e a IA transfere para o departamento da regra; bloco do chatbot + erro do provedor;
limite de tokens do mês.

## Precisa do Weverton

- Uma chave real para validar com IA de verdade (Gemini gratuito em aistudio.google.com ou Groq em console.groq.com).
  Todo o fluxo foi testado com o provedor "Teste"; a chamada real a cada provedor segue a documentação deles, mas não foi feita com chave real.

## Ficou para depois

- Busca por significado (vetores com pgvector) além da busca textual.
- Reimportação automática de páginas quando o site muda.
