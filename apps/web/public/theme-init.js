// Aplica o tema salvo antes da primeira pintura (evita "piscar" claro/escuro).
// Padrão: Mirage (escuro). Arquivo separado porque a CSP do site bloqueia script inline.
(function () {
  var t = 'dark';
  try { if (localStorage.getItem('g360-theme') === 'light') t = 'light'; } catch (e) { /* sem armazenamento: escuro */ }
  document.documentElement.setAttribute('data-theme', t);
  // Barra do sistema no celular com a mesma cor do app
  var m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', t === 'light' ? '#ffffff' : '#161830');
})();
