# Deploy Ahaar Chef

The backend and website are separate deployments:

```text
backend/ahaar-chef-backend/  -> Render web service + persistent SQLite disk
frontend/                    -> Vercel static site
```

Both platforms deploy from the connected Git repository. Push the project to a private GitHub repository, then connect that repository in Render and Vercel. Do not upload secrets or database files.

## 1. Prepare production integrations

The backend deliberately refuses to start in production until these are configured:

- `JWT_SECRET` (Render generates this in the Blueprint config)
- `ADMIN_PHONE` (the owner's real 10-digit mobile number)
- Razorpay key ID, key secret, and webhook secret
- `CORS_ORIGIN` (initially `http://localhost:3000`; replace it with the exact Vercel URL before publishing the frontend)
- An SMS/WhatsApp OTP provider connected in `backend/ahaar-chef-backend/src/sms.js`

**The SMS sender is currently a stub.** Choose and connect a provider before expecting Render's health check to pass. Do not set `NODE_ENV=development` on a public service: development mode returns OTPs in API responses and enables mock payments.

## 2. Deploy the backend to Render

1. In Render, create a **Blueprint** from the project repository. Render reads the root `render.yaml`; the service root is already set to `backend/ahaar-chef-backend/`.
2. Set the prompted `ADMIN_PHONE`, Razorpay values, and `CORS_ORIGIN`. Keep `NODE_ENV=production`; the Blueprint generates `JWT_SECRET`.
3. The service uses `/var/data/ahaar.db` on a persistent disk. The configured Render Starter service/disk is paid; do not remove the disk for a live ordering system, or SQLite data may be lost on redeploy/restart.
4. Once configured, confirm `https://<your-render-service>.onrender.com/health` returns `{"ok":true}`. Save this base URL; do not add `/api`.

Render's `PORT` is assigned automatically. The deployment uses Node 22.13.1, which supports the backend's built-in SQLite module.

## 3. Connect and deploy the frontend to Vercel

After the backend is healthy and its URL is known:

1. In `frontend/js/script.js`, replace the local default in the labelled API configuration block with the Render base URL:

   ```js
   window.AC_API_URL = 'https://<your-render-service>.onrender.com';
   ```

2. In Render, change `CORS_ORIGIN` to the exact Vercel production origin, for example `https://ahaar-chef.vercel.app` (no trailing slash), and redeploy the backend.
3. In Vercel, import the same repository and set **Root Directory** to `frontend`. Leave the build command empty; Vercel serves the static HTML, CSS, and JavaScript directly. The included `vercel.json` handles the clean routes.
4. Open the Vercel URL and check the browser console and Network panel. Test OTP login and Razorpay only after their production providers/keys are configured.

Set `CORS_ORIGIN` to one exact origin. The current backend CORS middleware does not parse a comma-separated origin list; use the production Vercel origin.

## Local development

Use the existing instructions in `backend/ahaar-chef-backend/README.md`. The frontend's default API URL remains `http://localhost:4000` for local work.
