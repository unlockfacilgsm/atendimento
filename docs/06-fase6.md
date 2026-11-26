# Fase 6 — Chatbots (concluída em 26/11/2026)

## Construtor visual (menu Chatbots)

- Canvas com arrastar e soltar (React Flow 12): blocos ligados por saídas rotuladas (opções do menu, Sim/Não,
  "Sem resposta", "Resposta inválida", dentro/fora do horário…). Cada saída liga em um bloco.
- **24 blocos funcionando + 1 sinalizado**: Início, Enviar mensagem, Enviar imagem, Enviar documento, Enviar áudio,
  Menu de opções, Fazer pergunta (texto, número, e-mail, telefone, data), Aguardar resposta, Solicitar avaliação (1–5, gravada),
  Verificar condição (variável, última mensagem, campo do contato, etiqueta, já comprou, já cadastrado; E/OU),
  Verificar palavra-chave, Verificar horário (personalizado ou de um departamento), Verificar dia da semana, Salvar variável,
  Aguardar tempo, Executar outro fluxo, Adicionar/Remover etiqueta, Adicionar nota interna, Marcar prioridade,
  Consultar contato, Transferir para atendente, Transferir para departamento, Encerrar atendimento.
  **Transferir para agente de IA** aparece, mas fica bloqueado até a Fase 7 (a publicação recusa fluxos que o usem).
- Variáveis nos textos (`{{nome}}`, `{{saudacao}}`…) e as que o fluxo guarda (`{{resposta}}`, perguntas, `contato_*`).
- **Rascunho salvo automaticamente**; **desfazer/refazer** (Ctrl+Z / Ctrl+Shift+Z); duplicar e excluir blocos.
- **Validação ao vivo** (a mesma regra no editor e no servidor): blocos incompletos ficam em vermelho, lista de problemas clicável,
  avisos de blocos soltos. Na publicação o servidor também confere se etiquetas, departamentos, atendentes, arquivos e outros fluxos
  existem e são da própria empresa.
- **Testar (simulador)**: conversa com o rascunho sem enviar nada; destaca o bloco em espera; botões "pular pausa" e
  "cliente não respondeu".
- **Publicar** gera uma versão imutável (com nota); conversas em andamento terminam na versão em que começaram.
  **Versões**: restaurar qualquer publicação para o rascunho. **Ativar/desativar**, **duplicar**, **excluir**, **categorias**.
- **Configurações do chatbot**: gatilho (conversa nova, palavra-chave contém/exata, qualquer mensagem sem atendente, manual),
  números de WhatsApp, prioridade entre chatbots, departamento associado.
- **Execuções**: histórico das últimas 100 (status, versão, contato) com cada passo e os erros.

## Robô × pessoas

- O robô só responde conversa **sem atendente**. Quando alguém assume (no painel, por transferência ou respondendo no celular),
  ele para **naquela conversa**. Nunca respondem juntos (testado).
- **Devolver ao robô** (menu da conversa): continua do bloco onde parou (variáveis preservadas) ou inicia outro fluxo.
- Fim do fluxo sem transferir: a conversa vai para a fila (departamento, se houver; senão o padrão).
- Erro no fluxo (ex.: arquivo apagado): a mensagem do cliente **não se perde**, a conversa vai para as pessoas e o erro aparece
  em Execuções. O robô roda isolado (SAVEPOINT) dentro da gravação da mensagem.
- Pausas e prazos de resposta continuam mesmo com o painel fechado (tarefa do worker a cada 5 s).
- Proteção contra ciclos (fluxo que se repete sem esperar o cliente é interrompido com erro claro).
- Mensagens do robô aparecem identificadas como "Robô" no atendimento; eventos na linha do tempo.

## Testes (92 no total, 15 novos)

Motor: menu (número, texto, palavra extra), validação de respostas, tentativas e saída "inválida", condições, palavras-chave,
pausa/prazo, ciclo. De ponta a ponta pelo WhatsApp simulado: validação e referências de outra empresa, menu → atendente,
menu → departamento e robô não responde junto com pessoa, devolver ao robô continuando o fluxo, celular pausa o robô,
pausa e prazo pela tarefa de tempo + avaliação gravada, erro sem perder mensagem, gatilho por palavra-chave, simulador,
bloqueio por plano.

## Correções feitas durante a fase

- Palavra-chave com pontuação ("horário?") não casava: o normalizador agora remove pontuação.
- Ordem do histórico: mensagens e eventos gravados na mesma transação tinham o mesmo horário (ordem aleatória);
  agora usam o horário real de cada linha (`clock_timestamp()`).
- Evento "conectado" do WhatsApp era gravado depois do status (quem lia na hora não via o evento).
- Permissão faltando para registrar o histórico ao "devolver ao robô" (migration 0007).
- Editor: bloco novo aparecia no centro da janela (podia cair atrás do painel); agora no centro do canvas.
- Testes: cada arquivo de teste agora começa com o worker de WhatsApp vazio (antes acumulava números de outros arquivos).

## Ficou para depois

- Bloco de IA: Fase 7. Botões/listas interativas do WhatsApp: não suportados por esta conexão (menu é texto numerado).
- Arrastar blocos da paleta para o canvas (hoje é clique para adicionar).
