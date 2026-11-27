// Aplica o tema salvo antes de renderizar (evita piscar claro→escuro).
// Arquivo separado (não inline) para funcionar com a Content-Security-Policy de produção.
try {
  var t = localStorage.getItem('theme') || 'system';
  var dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  if (dark) document.documentElement.classList.add('dark');
} catch (e) {}
