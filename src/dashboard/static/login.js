// Sign-in page: posts the password as JSON and goes to the dashboard on success.
'use strict';

const form = document.getElementById('signin');
const input = document.getElementById('password');
const error = document.getElementById('password-error');
const submit = document.getElementById('submit');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.textContent = '';
  input.removeAttribute('aria-invalid');
  if (input.value === '') {
    error.textContent = 'Enter the password.';
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }
  submit.disabled = true;
  submit.setAttribute('aria-busy', 'true');
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ password: input.value }),
    });
    if (res.ok) {
      window.location.replace('/');
      return;
    }
    const data = await res.json().catch(() => ({}));
    error.textContent = data.error || 'Sign-in failed.';
    input.setAttribute('aria-invalid', 'true');
    input.select();
    input.focus();
  } catch {
    error.textContent = 'Could not reach the server. Check the connection and try again.';
  } finally {
    submit.disabled = false;
    submit.removeAttribute('aria-busy');
  }
});
