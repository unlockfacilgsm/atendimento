# Inicia o ambiente local da Plataforma de Atendimento:
#   Docker Desktop -> Postgres (5441) + Redis (6381) -> API (3200) + worker -> painel (5190) -> navegador
# Uso: clique duplo em iniciar.bat  (ou: powershell -ExecutionPolicy Bypass -File iniciar.ps1)
param([switch]$NoBrowser)

# 'Continue': no PowerShell 5.1, 'Stop' transforma qualquer saida de erro do docker/npm em excecao
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot

function Step($msg) { Write-Host "`n>> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "   $msg" -ForegroundColor Green }
function Fail($msg) { Write-Host "`nERRO: $msg" -ForegroundColor Red; Read-Host "Pressione Enter para sair"; exit 1 }

function Test-Port($port) {
  [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

function Test-Docker {
  docker info *> $null
  return ($LASTEXITCODE -eq 0)
}

# O worker nao abre porta: procura o processo pelo comando.
function Test-Worker {
  [bool](Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*plataforma-atendimento*' -and $_.CommandLine -like '*worker*' })
}

# 0. Configuracao da API
if (-not (Test-Path "$root\apps\api\.env")) {
  Fail "Arquivo apps\api\.env nao encontrado. Copie apps\api\.env.example para apps\api\.env e preencha JWT_SECRET e ENCRYPTION_KEY."
}

# 1. Docker Desktop
Step "Verificando Docker..."
if (-not (Test-Docker)) {
  $dd = "C:\Program Files\Docker\Docker\Docker Desktop.exe"
  if (-not (Test-Path $dd)) { Fail "Docker Desktop nao encontrado em $dd" }
  Start-Process $dd
  Write-Host "   Iniciando Docker Desktop (pode levar ate 2 minutos)..." -NoNewline
  $limite = (Get-Date).AddMinutes(3)
  while (-not (Test-Docker)) {
    if ((Get-Date) -gt $limite) { Fail "Docker nao respondeu a tempo. Abra o Docker Desktop manualmente e rode de novo." }
    Write-Host "." -NoNewline
    Start-Sleep -Seconds 3
  }
  Write-Host ""
}
Ok "Docker pronto."

# 2. Banco e Redis (o compose cria os papeis do banco e o banco de testes na primeira vez)
Step "Subindo banco (plataforma-pg) e Redis (plataforma-redis)..."
docker compose -f "$root\infra\docker-compose.yml" up -d --wait
if ($LASTEXITCODE -ne 0) { Fail "Nao foi possivel subir o banco/Redis. Veja a mensagem acima." }
Ok "Postgres na porta 5441 e Redis na 6381 (so nesta maquina)."

# 3. Dependencias e pacote compartilhado (so na primeira vez)
if (-not (Test-Path "$root\node_modules")) {
  Step "Instalando dependencias (primeira vez)..."
  Push-Location $root; npm install; Pop-Location
}
if (-not (Test-Path "$root\packages\shared\dist")) {
  Step "Compilando o pacote compartilhado..."
  Push-Location $root; npm run build:shared; Pop-Location
}

# 4. API, worker e painel em janelas proprias (a API aplica as migracoes ao iniciar)
function Start-Window($titulo, $dir, $cmd) {
  Start-Process powershell -ArgumentList '-NoExit', '-Command', "`$host.UI.RawUI.WindowTitle='Plataforma - $titulo'; Set-Location '$root\$dir'; $cmd"
}
Step "Iniciando aplicacao..."
if (Test-Port 3200) { Ok "API ja esta rodando na porta 3200." } else { Start-Window 'API' 'apps\api' 'npm run dev'; Ok "API iniciando em nova janela (porta 3200)." }

# O worker depende das migracoes que a API aplica: espera a API antes de abri-lo.
Write-Host "   Aguardando a API responder..." -NoNewline
$limite = (Get-Date).AddSeconds(90)
while (-not (Test-Port 3200)) {
  if ((Get-Date) -gt $limite) { Fail "A API nao subiu em 90 segundos. Veja a janela 'Plataforma - API'." }
  Write-Host "." -NoNewline
  Start-Sleep -Seconds 2
}
Write-Host ""

if (Test-Worker) { Ok "Worker (WhatsApp, robos, IA, campanhas) ja esta rodando." } else { Start-Window 'worker' 'apps\api' 'npm run worker'; Ok "Worker iniciando em nova janela." }
if (Test-Port 5190) { Ok "Painel ja esta rodando na porta 5190." } else { Start-Window 'painel' 'apps\web' 'npm run dev'; Ok "Painel iniciando em nova janela (porta 5190)." }

# 5. Espera o painel responder e abre o navegador
Write-Host "   Aguardando o painel responder..." -NoNewline
$limite = (Get-Date).AddSeconds(90)
while (-not (Test-Port 5190)) {
  if ((Get-Date) -gt $limite) { Fail "O painel nao subiu em 90 segundos. Veja a janela 'Plataforma - painel'." }
  Write-Host "." -NoNewline
  Start-Sleep -Seconds 2
}
Write-Host ""

Write-Host "`nTudo pronto!" -ForegroundColor Green
Write-Host "   Painel das empresas:  http://localhost:5190"
Write-Host "   Painel do SaaS:       http://localhost:5190/saas"
Write-Host "   E-mails de teste:     http://127.0.0.1:3200/api/dev/emails  (codigos de cadastro/login sem Resend)"
Write-Host "   Para parar: feche as janelas 'Plataforma - API', 'Plataforma - worker' e 'Plataforma - painel'."
if (-not $NoBrowser) { Start-Process "http://localhost:5190" }
