(() => {
  const allowed = ['default','mono','ember','purple','forest','ocean','rose'];
  fetch('/api/me', { credentials: 'same-origin' })
    .then(r => r.ok ? r.json() : null)
    .then(me => {
      if (!me) return;
      const theme = allowed.includes(me.theme) ? me.theme : 'default';
      document.body.dataset.theme = theme;
    })
    .catch(() => {});
})();
