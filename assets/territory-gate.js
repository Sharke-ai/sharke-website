// The server repeats this check before touching Stripe. Keep the answer in
// the current checkout only, including when storage or cookies are disabled.
(function () {
  const invalid = "Enter a 9-digit EIN, or tick the box if you don't have one.";
  const unavailable = "Checkout didn't start. Please try again in a minute.";
  let active = null;

  async function post(name, body) {
    const response = await fetch('/.netlify/functions/' + name, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return response.json();
  }

  function gate(plan, proceed, mount, refusal, previous) {
    if (active) return;
    const box = document.createElement(mount ? 'section' : 'dialog');
    box.className = 'skt-box';
    box.setAttribute('aria-labelledby', 'skt-heading');
    active = box;
    (mount || document.body).prepend(box);

    function close() {
      if (!mount) box.close();
      box.remove();
      active = null;
    }
    function cancel() {
      if (!mount) { close(); return; }
      // Leave a way back after cancelling the inline form.
      box.removeAttribute('aria-labelledby');
      box.innerHTML = '<button class="skt-go" type="button">Continue</button>';
      const resume = box.querySelector('button');
      resume.onclick = function () { close(); gate(plan, proceed, mount); };
      resume.focus();
    }
    if (!mount) box.oncancel = function (event) { event.preventDefault(); cancel(); };

    function callFirst() {
      box.innerHTML = `
        <h2 id="skt-heading" tabindex="-1">Let's talk first</h2>
        <p>Your organization's budget is over $5 million. At that size we start with a short call, so the work is set up around your team.</p>
        <div class="skt-actions">
          <a class="skt-go" href="https://calendly.com/collin-sharke?utm_source=website&amp;utm_campaign=territory">Request a call</a>
          <button type="button" class="skt-cancel">Cancel</button>
        </div>`;
      box.querySelector('.skt-cancel').onclick = cancel;
      if (!mount && !box.open) box.showModal();
      box.querySelector('h2').focus();
    }

    if (refusal === 'TERRITORY_CALL_REQUEST') { callFirst(); return; }
    box.innerHTML = `
      <form>
        <h2 id="skt-heading">Your organization's EIN</h2>
        <p id="skt-why">We use it to read your organization's size from its public IRS filing.</p>
        <input type="text" id="skt-ein" inputmode="numeric" aria-labelledby="skt-heading" aria-describedby="skt-why skt-msg" placeholder="12-3456789" autocomplete="off">
        <label><input type="checkbox" id="skt-noein"> We don't have an EIN</label>
        <p id="skt-msg" role="alert"></p>
        <div class="skt-actions">
          <button type="submit" class="skt-go" id="skt-go">Continue</button>
          <button type="button" class="skt-cancel">Cancel</button>
        </div>
      </form>`;
    const input = box.querySelector('#skt-ein');
    const none = box.querySelector('#skt-noein');
    const go = box.querySelector('#skt-go');
    const message = box.querySelector('#skt-msg');
    const form = box.querySelector('form');
    box.querySelector('.skt-cancel').onclick = cancel;
    if (previous) {
      input.value = previous.ein;
      none.checked = input.disabled = previous.no_ein;
    }
    function showError(code) {
      message.textContent = code === 'EIN_REQUIRED' ? invalid : unavailable;
      if (code === 'EIN_REQUIRED') input.setAttribute('aria-invalid', 'true');
      (none.checked ? none : input).focus();
    }
    form.oninput = function () {
      input.disabled = none.checked;
      message.textContent = '';
      input.removeAttribute('aria-invalid');
    };
    if (!mount) box.showModal();
    if (refusal) showError(refusal);

    form.onsubmit = async function (event) {
      event.preventDefault();
      if (go.disabled) return;
      const raw = input.value.trim();
      if (!none.checked && !/^\d{2}-?\d{7}$/.test(raw)) { showError('EIN_REQUIRED'); return; }
      const answer = { ein: none.checked ? '' : raw.replace('-', ''), no_ein: none.checked };
      go.disabled = none.disabled = input.disabled = true;
      form.setAttribute('aria-busy', 'true');
      let result;
      try {
        result = await post('territory-check', { plan, ...answer });
      } catch {
        // The session handler also verifies the answer when this preflight fails.
        result = { route: 'card' };
      }
      if (!form.isConnected) return;
      if (result?.route === 'call_request') { callFirst(); return; }
      if (result?.error || result?.route !== 'card') {
        go.disabled = none.disabled = false;
        input.disabled = none.checked;
        form.removeAttribute('aria-busy');
        showError(result?.error);
        return;
      }
      close();

      // Stripe may wrap a rejection from fetchClientSecret. Retain the refusal
      // code until that attempt settles so the buyer still sees the right action.
      let reason = 'CHECKOUT_FAILED';
      proceed({
        async session(options) {
          const checkout = await post('create-checkout-session', { ...options, plan, ...answer });
          if (checkout?.route === 'call_request') reason = 'TERRITORY_CALL_REQUEST';
          else if (checkout?.error) reason = checkout.error;
          else if (checkout?.clientSecret) return checkout.clientSecret;
          throw new Error('Checkout refused');
        },
        retry() { gate(plan, proceed, mount, reason, answer); }
      });
    };
  }

  window.skTerritory = { gate };
})();
