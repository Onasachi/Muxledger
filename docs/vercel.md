# The dashboard on Vercel

Only the dashboard. The API, the pay page and everything that holds keys or data stay where they are; the dashboard
asks the API, over HTTPS, with the API key of whoever has signed in. That key passes through Vercel, so sign in with
one that can only `read`, and, where real money is, think about whether it should pass through there at all.

1. **Add New → Project**, import this repository, and set the **Root Directory** to `apps/dashboard`. What to install
   and build, and where to run it (Stockholm), is in [`vercel.json`](../apps/dashboard/vercel.json).
2. **Environment Variables**, for Production:

   | Variable            |                                                                   |
   | ------------------- | ----------------------------------------------------------------- |
   | `MUXLEDGER_API_URL` | `https://` and the name of the server, without a path             |
   | `DASHBOARD_PAGES`   | `admin`                                                           |
   | `DASHBOARD_SECRET`  | `openssl rand -base64 32`, as a secret. It encrypts the sessions. |

3. **Deploy.** In **Settings → Build and Deployment**, choose Node.js 24.
4. **Settings → Deployment Protection**: **Vercel Authentication** for **All Deployments**. Then only who may see
   the project gets as far as the page that asks for the API key.

A push to `main` is deployed if it changed the dashboard, or what it is made of.

`mux run --rm cli key create <business> --name dashboard --scopes read` makes a key that can only read. (Pausing payouts, resolving
deposits and sending webhooks again need `write` and `withdraw`.)

Tried: installed and built with these commands from a fresh clone, and run against a server on Testnet. Signing in,
and every page.
