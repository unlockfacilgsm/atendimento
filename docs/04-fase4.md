# Fase 4 — Atendimento (concluída em 26/11/2026)

## O que funciona

**Caixa de entrada (3 colunas)**
- Abas com contadores: Todas, Minhas, Não atribuídas, Aguardando, Em atendimento, Aguardando cliente, Robô (aparece quando houver),
  Transferidas, Em espera, Prioritárias, Finalizadas. Filtro por departamento (com quantos estão na fila) e busca.
- Cada conversa mostra responsável (avatar), departamento, prioridade, privada, tempo de espera, "transferida para você", em espera.
- Som de nova mensagem (liga/desliga por navegador). A conversa aberta fica no endereço (`?c=`), dá para compartilhar o link.

**Ações** (todas registradas na linha do tempo da conversa)
- Atender (assumir), Assumir de outro (exige "transferir"), Transferir para departamento (vai para a fila e é distribuída)
  ou para atendente (lista com online/pausa/carga) com nota opcional, Finalizar, Reabrir, Prioridade, Em espera,
  Privar/Liberar (só o responsável e a gestão veem), Tirar responsável.
- Responder uma conversa sem dono assume automaticamente. Conversa com outro atendente: o campo de mensagem fica
  bloqueado ("Em atendimento por X") — robô e pessoas nunca respondem descontroladamente ao mesmo tempo.
- Estados por conversa: **robô**, **aguardando atendente**, **em atendimento**. O estado "robô" já existe no banco;
  quem o usa é o construtor de chatbots (Fase 6).

**Quem vê o quê** (aplicado no banco de consultas, nas ações E no tempo real)
- Conversa atribuída a mim: sempre. Atribuída a outra pessoa: só com "Ver conversas de outros operadores".
- De outro departamento: só com "Visualizar outros departamentos". Privada: só o responsável e quem gerencia a equipe.
- O servidor de tempo real filtra cada evento por pessoa; quem deixa de ter acesso (transferência) recebe "sumir da lista".

**Departamentos** (Equipe → Departamentos): nome, cor, descrição, responsável, membros, ativo, horário de funcionamento por dia,
mensagem de fila e de fora do horário, distribuição **automática por menor carga**, **rodízio** ou **manual**, limite de conversas por atendente.
- Distribuição escolhe só quem está **online** (painel aberto), **disponível** (botão Disponível/Em pausa no topo) e pode responder.
- Sem ninguém disponível: o cliente recebe a mensagem de fila (ou de fora do horário) uma vez; a cada 20 s o worker tenta de novo.

**Respostas rápidas** (menu Respostas rápidas e "/" no chat): atalho, título, mensagem, categoria, escopo (equipe, departamento, pessoal),
imagem opcional, contador de uso, prévia com dados de exemplo. Variáveis: `{{nome}} {{primeiro_nome}} {{telefone}} {{atendente}}
{{departamento}} {{empresa}} {{data}} {{hora}} {{saudacao}}` (preenchidas no fuso da empresa).

**Notas internas**: no painel do cliente; acompanham o contato entre conversas; só o autor ou a gestão apaga.

**Configurações → Atendimento**: departamento das conversas novas, assinatura do atendente (`*Nome:*`), confirmação de leitura ao cliente,
finalizar conversas paradas após N horas, mensagens automáticas (ao atribuir, transferir, finalizar, finalizar por inatividade).

**Painel do cliente** (coluna direita): nome (editável com "Gerenciar contatos"), telefone (copiar), responsável, departamento, número,
situação, notas, atendimentos anteriores. Foto de perfil buscada automaticamente quando o contato é novo (se a pessoa permitir).

## Testes (67 no total, 13 novos)

Visibilidade por departamento/atribuição/privada; responder assume e bloqueia o outro; distribuição por menor carga só para
online e disponível; fila com aviso único e distribuição quando alguém entra; departamento padrão; finalizar/reabrir com
mensagem e contadores; cliente que volta abre conversa nova; auto-finalizar por inatividade; confirmação de leitura;
notas (escopo e isolamento); respostas rápidas (escopo, duplicado, variáveis, envio); tempo real filtrado por departamento;
regras de departamento (membros só da empresa, não exclui com conversas abertas).

## Correções feitas durante a fase

- `PUT /api/settings` substituía o JSON inteiro (apagaria as configurações de atendimento): agora mescla.
- Lista de conversas dava erro em abas sem filtro por pessoa (parâmetro sem uso no Postgres).
- Confirmação de leitura: ordem das mensagens podia inverter com recebimentos simultâneos.
- Linha do tempo: evento e mensagem do mesmo instante agora aparecem na ordem certa.
- Resposta rápida escolhida e editada não contava o uso.

## Ficou para depois (e onde)

- **Chat interno entre funcionários**: não entrou nesta fase (pendente — pode ser feito junto com a Fase 9 ou antes, se preferir).
- **Feriados** nos horários: só dias da semana por enquanto.
- **"Digitando…"** para o cliente: não implementado.
- Etiquetas, campos personalizados, histórico de compras e oportunidades no painel do cliente: **Fase 5 (CRM)**.
- Devolver ao robô: **Fase 6 (Chatbots)**.
