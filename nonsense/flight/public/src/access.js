// A local sharing reminder. No network request or saved unlock state.
const form = document.getElementById('access');
const password = document.getElementById('password');
const error = document.getElementById('access-error');
password.addEventListener('input', () => {
  password.removeAttribute('aria-invalid');
  error.textContent = '';
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (password.value !== 'wanderers') {
    error.textContent = 'Incorrect password.';
    password.setAttribute('aria-invalid', 'true');
    password.value = '';
    password.focus();
    return;
  }
  password.value = '';
  form.remove();
  const stage = document.getElementById('stage');
  stage.removeAttribute('inert');
  stage.style.removeProperty('visibility');
  stage.dispatchEvent(new Event('unlock'));
  document.getElementById('space').focus({ preventScroll: true });
});
