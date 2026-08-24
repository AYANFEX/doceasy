// ─── DOCEASY API Client ─────────────────────────────────────
const API_BASE = "https://doceasy-production-f15d.up.railway.app/api";

function getToken() { return localStorage.getItem('de_token'); }
function setToken(t) { localStorage.setItem('de_token', t); }
function removeToken() { localStorage.removeItem('de_token'); }
function setUser(u) { localStorage.setItem('de_user', JSON.stringify(u)); }
function getUser() { try { return JSON.parse(localStorage.getItem('de_user')); } catch { return null; } }
function removeUser() { localStorage.removeItem('de_user'); }

async function request(method, path, body = null, isFormData = false) {
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (!isFormData && body) headers['Content-Type'] = 'application/json';

  const opts = { method, headers };
  if (body) opts.body = isFormData ? body : JSON.stringify(body);

  const res = await fetch(`${API_BASE}${path}`, opts);

  // Handle non-JSON (e.g. file downloads)
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    if (!res.ok) throw new Error(`Request failed: ${res.status}`);
    return res;
  }

  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`);
  return data;
}

const api = {
  // Auth
  auth: {
    login:  (email, password) => request('POST', '/auth/login', { email, password }),
    me:     ()                 => request('GET',  '/auth/me'),
    logout: ()                 => request('POST', '/auth/logout'),
  },

  // Admin
  admin: {
    // Users
    listUsers:      ()           => request('GET',    '/admin/users'),
    getUser:        (id)         => request('GET',    `/admin/users/${id}`),
    createUser:     (data)       => request('POST',   '/admin/users', data),
    updateUser:     (id, data)   => request('PATCH',  `/admin/users/${id}`, data),
    deleteUser:     (id)         => request('DELETE', `/admin/users/${id}`),
    // Categories
    listCategories: ()           => request('GET',    '/admin/categories'),
    createCategory: (data)       => request('POST',   '/admin/categories', data),
    updateCategory: (id, data)   => request('PATCH',  `/admin/categories/${id}`, data),
    deleteCategory: (id)         => request('DELETE', `/admin/categories/${id}`),
    // Overview
    stats:          ()           => request('GET',    '/admin/stats'),
    activity:       (limit = 20) => request('GET',    `/admin/activity?limit=${limit}`),
  },

  // Templates
  templates: {
    list:        (params = {}) => {
      const q = new URLSearchParams(params).toString();
      return request('GET', `/templates${q ? '?' + q : ''}`);
    },
    get:         (id)           => request('GET',    `/templates/${id}`),
    upload:      (formData)     => request('POST',   '/templates/upload', formData, true),
    update:      (id, data)     => request('PATCH',  `/templates/${id}`, data),
    delete:      (id)           => request('DELETE', `/templates/${id}`),
    saveFields:  (id, fields)   => request('POST',   `/templates/${id}/fields`, { fields }),
    saveCoords:  (id, data)     => request('POST',   `/templates/${id}/image-coords`, data),
    previewUrl:  (id) => `${API_BASE}/templates/${id}/preview`,
    uploadScreenshot: (id, fd) => request('POST', `/templates/${id}/screenshot`, fd, true),
    download:    async (id) => {
      const res = await request('GET', `/templates/${id}/download`);
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const match = cd.match(/filename="(.+)"/);
      const filename = match ? match[1] : `template-${id}.docx`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    },
    replaceFile: (id, formData) => request('POST', `/templates/${id}/replace-file`, formData, true),
  },

  // Documents
  documents: {
    list:     (params = {}) => {
      const q = new URLSearchParams(params).toString();
      return request('GET', `/documents${q ? '?' + q : ''}`);
    },
    get:      (id)           => request('GET',    `/documents/${id}`),
    create:   (formData)     => request('POST',   '/documents', formData, true),
    update:   (id, formData) => request('PATCH',  `/documents/${id}`, formData, true),
    setStatus:(id, status)   => request('PATCH',  `/documents/${id}/status`, { status }),
    download: async (id)     => {
      const res = await request('GET', `/documents/${id}/download`);
      // res is a Response object (non-JSON)
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const match = cd.match(/filename="(.+)"/);
      const filename = match ? match[1] : `document-${id}.docx`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    },
    delete:   (id)           => request('DELETE', `/documents/${id}`),
    share:    (id, days)     => request('POST',   `/documents/${id}/share`, { expires_in_days: days }),
  },

  // Public share
  share: {
    get:      (token)  => request('GET', `/share/${token}`),
    download: async (token) => {
      const res = await request('GET', `/share/${token}/download`);
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const match = cd.match(/filename="(.+)"/);
      const filename = match ? match[1] : `document.docx`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    },
  },
};

window.api = api;
window.auth = { getToken, setToken, removeToken, setUser, getUser, removeUser };
