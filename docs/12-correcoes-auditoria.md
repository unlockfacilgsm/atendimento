# Correções da auditoria e autenticação por e-mail

Data: 27/11/2026. Base: auditoria F-01..F-15. Todas as correções têm teste de regressão
feito direto pela API (`apps/api/test/*.test.ts`) e rodam em `npm run ci`.

## O que mudou para quem usa

- **Cadastro**: a pessoa preenche os dados e recebe um código de 6 dígitos por e-mail. A empresa
  (e o teste grátis) só é criada depois do código.
- **Entrar**: depois da senha, em dispositivo novo, pede um código enviado por e-mail.
  "Confiar neste dispositivo" pula o código por 30 dias naquele navegador.
- **Esqueci minha senha**: link na tela de entrada → código por e-mail → nova senha.
  Todos os acessos abertos e dispositivos confiáveis são encerrados.
- **Convites**: em Equipe → Adicionar → "Convidar por e-mail" (padrão). A pessoa abre o link,
  cria a própria senha e entra com o papel escolhido. A opção antiga (senha temporária) continua.
- **Senha temporária**: o servidor bloqueia tudo até a troca (antes, só a tela bloqueava).
- O administrador do SaaS continua usando o app autenticador (TOTP), agora sem reaproveitar código.

## Configuração do e-mail (Resend) — o que você precisa fazer

1. Criar conta em resend.com.
2. **Domains → Add Domain**: use um subdomínio seu (ex.: `mail.suaempresa.com.br`) e crie no DNS
   os registros que o Resend mostrar (DKIM e SPF; DMARC recomendado). Aguarde "Verified".
3. **API Keys → Create**: permissão "Sending access", restrita a esse domínio.
4. No servidor, em `infra/.env.prod`:
   ```
   RESEND_API_KEY=re_...            # nunca no Git nem no frontend
   RESEND_FROM_EMAIL=Central <nao-responda@mail.suaempresa.com.br>
   APP_NAME=Central de Atendimento
   REDIS_PASSWORD=...               # openssl rand -base64 32 | tr -d '/+='
   ```
   `APP_URL` já sai do `DOMAIN`. Em produção a API **não sobe** sem a chave, o remetente e o APP_URL.
5. Teste real (só depois do domínio verificado): cadastre uma empresa com o seu próprio e-mail
   e confirme que o código chega (caixa de entrada e spam).

Sem chave (desenvolvimento), os e-mails não saem da máquina: ficam em
`GET http://127.0.0.1:3200/api/dev/emails` (só acessível da própria máquina).

## Regras dos códigos

6 dígitos aleatórios · validade 10 min · uso único · só o HMAC no banco · 5 tentativas por código ·
15 tentativas erradas por conta/hora · reenviar só após 60 s · até 6 códigos por e-mail/hora e
30 por IP/hora · código novo invalida o anterior · respostas neutras (não revela se o e-mail existe) ·
tudo no log de auditoria.

## CI

`.github/workflows/ci.yml` roda tipos, testes, build e `npm audit` a cada push/PR. Para funcionar,
o repositório precisa estar no GitHub (ainda não há remoto configurado). Localmente: `npm run ci`.
