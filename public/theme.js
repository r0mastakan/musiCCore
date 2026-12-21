(() => {
  const allowed = ['default','mono','ember','purple','forest','ocean','rose'];
  document.body.dataset.theme = 'default';
  fetch('/api/version', {cache:'no-store'}).then(r=>r.ok?r.json():null).then(v=>{ if(v?.version) document.querySelectorAll('[data-site-version]').forEach(el=>el.textContent='v. '+v.version); }).catch(()=>{});
  fetch('/api/me', { credentials: 'same-origin' })
    .then(r => r.ok ? r.json() : null)
    .then(me => {
      if (!me) return;
      document.body.dataset.theme = allowed.includes(me.theme) ? me.theme : 'default';
    })
    .catch(() => {});
})();
