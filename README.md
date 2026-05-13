# DOCEASY — Document Automation for Abikaz

## Stack
- **Node.js + Express** — VPS backend
- **Cloudflare R2** — File storage (templates, images)
- **Cloudflare D1** — Database (SQLite via HTTP)
- **Cloudflare Worker** — Stable proxy URL (optional, add last)
- **Vanilla HTML/CSS/JS** — Frontend (served by Express)

---

## Setup

### 1. Cloudflare D1
1. Go to Cloudflare Dashboard → Workers & Pages → D1
2. Create a database called `doceasy`
3. Copy the **Database ID**
4. Run the schema: paste `schema.sql` into the D1 console and execute

### 2. Cloudflare R2
1. Go to R2 → Create Bucket → name it `doceasy`
2. Go to Manage R2 API Tokens → Create Token (Object Read & Write)
3. Copy Access Key ID and Secret Access Key

### 3. Cloudflare API Token (for D1 HTTP access)
1. Go to My Profile → API Tokens → Create Token
2. Use template: **Edit Cloudflare Workers**
3. Add permission: **D1 Edit**
4. Copy the token

### 4. VPS Setup
```bash
git clone <your-repo>
cd doceasy
npm install

cp .env.example .env
# Fill in all values in .env

npm start
# or for dev:
npm run dev
```

### 5. Create first admin user
```bash
# Run this once in node REPL or add a seed script
node -e "
const bcrypt = require('bcryptjs');
const { v4 } = require('uuid');
const { run } = require('./server/services/d1');
require('dotenv').config();

async function seed() {
  const id = v4();
  const hash = await bcrypt.hash('changeme123', 12);
  await run(
    'INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, ?)',
    [id, 'Admin', 'admin@abikaz.com', hash, 'admin']
  );
  console.log('Admin created: admin@abikaz.com / changeme123');
}
seed();
"
```

### 6. Cloudflare Worker (optional, add when VPS URL changes)
1. Go to Workers & Pages → Create Worker
2. Paste `worker/index.js`
3. Add environment variable: `VPS_URL` = your VPS URL (e.g. `http://123.45.67.89:3000`)
4. Deploy
5. Update `FRONTEND_URL` and `window.DOCEASY_API` in your frontend to use the Worker URL

---

## Environment Variables
```
PORT=3000
JWT_SECRET=<random 64 char string>
CF_R2_ACCOUNT_ID=<your account id>
CF_R2_ACCESS_KEY_ID=<r2 key>
CF_R2_SECRET_ACCESS_KEY=<r2 secret>
CF_R2_BUCKET_NAME=doceasy
CF_API_TOKEN=<cloudflare api token>
CF_ACCOUNT_ID=<your account id>
CF_D1_DATABASE_ID=<d1 database id>
FRONTEND_URL=https://your-worker.workers.dev
```

---

## Pages
| URL | Description |
|-----|-------------|
| `/` | Landing page |
| `/auth.html` | Login |
| `/home.html` | Dashboard — templates + recent docs |
| `/desk.html` | My documents |
| `/doc.html?id=XXX` | Single document — view, edit, download |
| `/share.html?token=XXX` | Public share view |
| `/admin/` | Admin dashboard |
| `/admin/users.html` | User management |
| `/admin/templates.html` | Template list |
| `/admin/template-create.html` | Create template |
| `/admin/template-create.html?id=XXX` | Edit template |

---

## Template Tag Syntax
| Tag | Field Type |
|-----|-----------|
| `{field_name}` | Text input |
| `{type:date:field}` | Date picker |
| `{type:number:field}` | Number input |
| `{type:textarea:field}` | Multi-line text |
| `{type:image:passport}` | Image upload (draw coords in admin) |

---

## How Image Placement Works
1. Admin uploads `.docx` with `{type:image:passport}` tag
2. In template editor, select the image field
3. Draw a rectangle on the A4 canvas
4. Click "Save Position" — stores x, y, width, height in mm
5. When user uploads a passport photo and downloads, the image is placed and sized exactly at those coordinates

---

## Document Flow
1. Admin creates template → users see it on Home
2. User clicks "Use Template" → enters document name
3. Document created (draft) with empty JSON data
4. User fills fields on `/doc.html` → saves JSON to D1
5. User clicks Download → `.docx` generated fresh from template + JSON
6. User can edit and re-download anytime until marked Final
