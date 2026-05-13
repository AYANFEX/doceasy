// ─── DOCEASY Auth helpers ─────────────────────────────────────

function requireAuth() {
  const token = window.auth.getToken();
  const user  = window.auth.getUser();
  if (!token || !user) {
    window.location.href = '/auth.html';
    return null;
  }
  return user;
}

function requireAdmin() {
  const user = requireAuth();
  if (user && user.role !== 'admin') {
    window.location.href = '/home.html';
    return null;
  }
  return user;
}

function redirectIfLoggedIn() {
  const token = window.auth.getToken();
  const user  = window.auth.getUser();
  if (token && user) {
    window.location.href = '/home.html';
  }
}

async function logout() {
  try { await window.api.auth.logout(); } catch {}
  window.auth.removeToken();
  window.auth.removeUser();
  window.location.href = '/auth.html';
}

function renderUserInSidebar(user) {
  const nameEl   = document.getElementById('sidebar-user-name');
  const roleEl   = document.getElementById('sidebar-user-role');
  const avatarEl = document.getElementById('sidebar-user-avatar');
  if (nameEl) nameEl.textContent = user.name;
  if (roleEl) roleEl.textContent = user.role;
  if (avatarEl) avatarEl.textContent = user.name.charAt(0).toUpperCase();

  // Hide admin nav if not admin
  if (user.role !== 'admin') {
    document.querySelectorAll('.admin-only').forEach(el => el.style.display = 'none');
  }

  // Mark active nav item
  const path = window.location.pathname;
  document.querySelectorAll('.nav-item[data-href]').forEach(item => {
    const href = item.getAttribute('data-href');
    if (path === href || path.startsWith(href) && href !== '/') {
      item.classList.add('active');
    }
  });
}

// Toast notification system
function toast(message, type = 'default', duration = 3500) {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);
  }

  const icons = {
    success: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`,
    error:   `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>`,
    warning: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>`,
    default: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`,
  };

  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icons[type] || icons.default}<span>${message}</span>`;
  container.appendChild(el);

  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = '0.2s ease';
    setTimeout(() => el.remove(), 200);
  }, duration);
}

// Confirm dialog
function confirm(message, onConfirm, danger = true) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay open';
  overlay.innerHTML = `
    <div class="modal" style="max-width:400px">
      <div class="modal-header" style="padding-bottom:16px">
        <h3 class="modal-title">Confirm</h3>
      </div>
      <div class="modal-body" style="padding-top:0">
        <p style="color:var(--gray-600);font-size:15px">${message}</p>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost btn-sm" id="confirm-cancel">Cancel</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'} btn-sm" id="confirm-ok">Confirm</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.querySelector('#confirm-cancel').onclick = () => overlay.remove();
  overlay.querySelector('#confirm-ok').onclick = () => { overlay.remove(); onConfirm(); };
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
}

function formatDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function statusBadge(status) {
  const map = {
    draft: '<span class="badge badge-yellow badge-dot">Draft</span>',
    final: '<span class="badge badge-green badge-dot">Final</span>',
  };
  return map[status] || `<span class="badge badge-gray">${status}</span>`;
}

window.requireAuth    = requireAuth;
window.requireAdmin   = requireAdmin;
window.redirectIfLoggedIn = redirectIfLoggedIn;
window.logout         = logout;
window.renderUserInSidebar = renderUserInSidebar;
window.toast          = toast;
window.confirmDialog  = confirm;
window.formatDate     = formatDate;
window.formatDateTime = formatDateTime;
window.statusBadge    = statusBadge;
