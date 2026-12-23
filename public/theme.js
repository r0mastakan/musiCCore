(() => {
  const allowed = ['default','mono','ember','purple','forest','ocean','rose'];
  document.body.dataset.theme = 'default';

  fetch('/api/version', {cache:'no-store'}).then(r=>r.ok?r.json():null).then(v=>{
    if(v?.version) document.querySelectorAll('[data-site-version]').forEach(el=>el.textContent='v. '+v.version);
  }).catch(()=>{});

  let enabled = true;
  let overlay = null;

  function removeEffects() {
    overlay?.remove();
    overlay = null;
  }

  function addEffects() {
    if (overlay || !enabled || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    overlay = document.createElement('div');
    overlay.className = 'mc-holiday-overlay';
    overlay.setAttribute('aria-hidden', 'true');

    const garland = document.createElement('div');
    garland.className = 'mc-holiday-garland';

    const wire = document.createElement('div');
    wire.className = 'mc-holiday-wire';
    garland.appendChild(wire);

    for (let i=0; i<22; i++) {
      const bulb = document.createElement('span');
      bulb.className = 'mc-holiday-bulb';
      bulb.style.left = (i / 21 * 100) + '%';
      bulb.style.animationDelay = (i % 5 * -0.3) + 's';
      garland.appendChild(bulb);
    }
    overlay.appendChild(garland);

    for (let i=0; i<38; i++) {
      const flake = document.createElement('span');
      flake.className = 'mc-snowflake';
      flake.textContent = ['❄','❅','❆'][i % 3];
      flake.style.left = Math.random()*100 + '%';
      flake.style.animationDuration = (9+Math.random()*13) + 's';
      flake.style.animationDelay = (-Math.random()*20) + 's';
      flake.style.fontSize = (9+Math.random()*10) + 'px';
      flake.style.opacity = (0.35+Math.random()*0.55).toFixed(2);
      overlay.appendChild(flake);
    }
    document.body.appendChild(overlay);
  }

  fetch('/api/me', {credentials:'same-origin'})
    .then(r=>r.ok?r.json():null)
    .then(me=>{
      if (!me) return;
      document.body.dataset.theme = allowed.includes(me.theme) ? me.theme : 'default';
      enabled = me.holidayEffects !== false;
      if (enabled) addEffects(); else removeEffects();
    })
    .catch(()=>{});

  addEffects();

  window.addEventListener('mc-holiday-change', e=>{
    enabled = e.detail.enabled;
    if (enabled) addEffects(); else removeEffects();
  });
})();
