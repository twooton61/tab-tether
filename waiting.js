// The background worker names the group in this popup's URL.
const groupName = new URLSearchParams(location.search).get('group');
if (groupName) {
  document.getElementById('group').textContent = `"${groupName}"`;
}

document.getElementById('dismiss').addEventListener('click', () => window.close());
document.getElementById('add').addEventListener('click', () => { location.href = 'popup.html'; });
document.getElementById('rules').addEventListener('click', () => {
  chrome.runtime.openOptionsPage().finally(() => window.close());
});
