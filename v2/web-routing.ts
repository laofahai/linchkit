async function buildPage(name: string, status = 200) {
  const file = Bun.file(new URL(`./web/dist/${name}`, import.meta.url));
  if (!(await file.exists())) {
    return new Response("Workspace build unavailable. Run bun run v2:build-web.", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return new Response(file, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

export function workspacePage(status = 200) {
  return buildPage("index.html", status);
}

export function previewPage() {
  return buildPage("preview.html");
}

export async function workspaceAsset(path: string) {
  if (!/^\/ui\/assets\/[\w-]+\.(?:js|css|woff2)$/.test(path)) {
    return new Response(null, { status: 404 });
  }
  const file = Bun.file(new URL(`./web/dist/${path.slice(4)}`, import.meta.url));
  if (!(await file.exists())) return new Response(null, { status: 404 });
  return new Response(file, {
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
const sections = new Set(["definition", "investigations", "account"]);
const name = /^[a-z][a-z0-9_]{0,63}$/;

export function signInDestination(url: URL) {
  const section =
    url.pathname === "/api/sign-in" ? url.searchParams.get("page") : url.pathname.slice(1);
  const query = new URLSearchParams();
  if (section && sections.has(section)) {
    const job = url.searchParams.get("job");
    if (
      section === "investigations" &&
      job &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(job)
    )
      query.set("job", job);
    return { path: `/${section}`, query };
  }
  const view = url.searchParams.get("view");
  const id = url.searchParams.get("id");
  if (view?.startsWith("read_") && name.test(view) && id && id.length <= 256) {
    query.set("view", view);
    query.set("id", id);
  }
  const list = url.searchParams.get("list");
  const state = url.searchParams.get("state");
  const task = url.searchParams.get("task");
  if (list?.startsWith("read_") && name.test(list)) {
    query.set("list", list);
    if (state && state.length <= 200) query.set("state", state);
  } else if (task && name.test(task)) query.set("task", task);
  return { path: "/", query };
}

export async function loginPage(url: URL, status = 200) {
  const response = await buildPage(`sign-in-${status}.html`, status);
  const { path, query } = signInDestination(url);
  if (path !== "/") query.set("page", path.slice(1));
  if (!query.size || response.status !== status) return response;
  const target = query.toString().replaceAll("&", "&amp;");
  const html = (await response.text()).replace(
    'action="/api/sign-in"',
    `action="/api/sign-in?${target}"`,
  );
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(html, { status, headers });
}

export function redirect(cookie: string, location = "/") {
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      "Set-Cookie": cookie,
      "Cache-Control": "no-store",
    },
  });
}
