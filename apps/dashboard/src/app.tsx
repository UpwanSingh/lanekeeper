// The dashboard (PLAN.md §20): session, routes, and the shell around org pages (header band, navigation,
// offline banner, keyboard shortcuts and quick search).
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, api, Me, type Me as MeT, Ok, ReposList, setCsrf } from "./api.ts";
import { useResource } from "./data.ts";
import { AccountPage } from "./pages/account.tsx";
import { AuditPage } from "./pages/audit.tsx";
import { DevicePage } from "./pages/device.tsx";
import { InvitePage } from "./pages/invite.tsx";
import { NewOrgPage } from "./pages/new-org.tsx";
import { OverviewPage } from "./pages/overview.tsx";
import { PoliciesPage } from "./pages/policies.tsx";
import { PrPage } from "./pages/pr.tsx";
import { RepoPage } from "./pages/repo.tsx";
import { ReportPage } from "./pages/report.tsx";
import { ReposPage } from "./pages/repos.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { SignInPage } from "./pages/sign-in.tsx";
import { UsagePage } from "./pages/usage.tsx";
import { match, navigate, useLocation } from "./router.ts";
import { ErrorState, Skeleton } from "./ui/states.tsx";
import { Trial, TrialBanner } from "./ui/trial.tsx";

interface Session {
  me: MeT;
  reload(): void;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession outside a signed-in page");
  return s;
}

const RETURN_KEY = "lk:return-to";

export function App() {
  const loc = useLocation();
  const me = useResource(async () => {
    const m = await api(Me, "/me");
    setCsrf(m.csrf ?? "");
    return m;
  }, []);

  if (loc.pathname === "/signin") return <SignInPage returnTo="/" onSignedIn={me.reload} />;
  if (me.state === "loading")
    return (
      <div className="solo" role="status" aria-label="Loading">
        <Skeleton height={32} width="40%" />
        <Skeleton height={16} />
      </div>
    );
  if (me.state === "error") {
    if (me.error instanceof ApiError && me.error.status === 401)
      return <SignInPage returnTo={loc.pathname + loc.search} onSignedIn={me.reload} />;
    return (
      <div className="solo">
        <ErrorState error={me.error} retry={me.reload} />
      </div>
    );
  }
  const session = { me: me.data, reload: me.reload };
  return (
    <SessionContext.Provider value={session}>
      <Routes />
    </SessionContext.Provider>
  );
}

/** GitHub sign-in leaves the app; remember where the visitor was headed. */
export function rememberReturn(to: string) {
  sessionStorage.setItem(RETURN_KEY, to);
}

function Routes() {
  const { me } = useSession();
  const loc = useLocation();
  const path = loc.pathname;

  useEffect(() => {
    if (path !== "/") return;
    // Back from GitHub sign-in: continue to the page that asked for it.
    const back = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    if (back && back !== "/" && back !== "/signin") navigate(back, { replace: true });
    else navigate(me.orgs[0] ? `/${me.orgs[0].slug}` : "/new", { replace: true });
  }, [path, me.orgs]);

  if (path === "/") return null;
  if (path === "/device") return <DevicePage />;
  if (path === "/new") return <NewOrgPage />;
  if (path === "/account") return <AccountPage />;
  const invite = match("/invite/:token", path);
  if (invite) return <InvitePage token={invite.token!} />;

  const slug = path.split("/")[1] ?? "";
  const org = me.orgs.find((o) => o.slug === slug);
  if (!org)
    return (
      <div className="solo">
        <h1>Nothing here</h1>
        <p>
          There's no organization called <code>{slug}</code> that you belong to.{" "}
          <a href="/" onClick={link("/")}>
            Go to your organizations
          </a>
          .
        </p>
      </div>
    );

  const rest = path.slice(slug.length + 1) || "/";
  const repo = match("/repos/:repo", rest) ?? match("/repos/:repo/:tab", rest);
  const prPage = match("/repos/:repo/pr/:pr", rest);
  const [page, title]: [React.ReactNode, string] =
    rest === "/"
      ? [<OverviewPage key="overview" org={org} />, "Overview"]
      : rest === "/repos"
        ? [<ReposPage key="repos" org={org} />, "Repositories"]
        : prPage && /^[1-9]\d*$/.test(prPage.pr ?? "")
          ? [
              <PrPage key="pr" orgSlug={org.slug} repoId={prPage.repo!} pr={Number(prPage.pr)} />,
              "Pull request",
            ]
          : repo
            ? [<RepoPage key="repo" org={org} repoId={repo.repo!} tab={repo.tab ?? "live"} />, "Repository"]
            : rest === "/settings"
              ? [<SettingsPage key="settings" org={org} />, "Settings"]
              : rest === "/usage"
                ? [<UsagePage key="usage" org={org} />, "Usage and cost"]
                : rest === "/audit"
                  ? [<AuditPage key="audit" org={org} />, "Audit log"]
                  : rest === "/policies"
                    ? [<PoliciesPage key="policies" org={org} />, "Policies"]
                    : rest === "/report"
                      ? [<ReportPage key="report" org={org} />, "Weekly report"]
                      : [<p key="none">This page doesn't exist.</p>, "Not found"];

  return (
    <Shell orgSlug={org.slug} title={title}>
      {page}
    </Shell>
  );
}

/** onClick for in-app links: client-side navigation, but let modified clicks open new tabs. */
export function link(to: string) {
  return (e: React.MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
}

export function A({
  to,
  children,
  ...rest
}: { to: string; children: React.ReactNode } & React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  const here = useLocation().pathname === to;
  return (
    <a href={to} onClick={link(to)} aria-current={here ? "page" : undefined} {...rest}>
      {children}
    </a>
  );
}

function useOnline(): boolean {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

function Shell({ orgSlug, title, children }: { orgSlug: string; title: string; children: React.ReactNode }) {
  const { me } = useSession();
  const online = useOnline();
  const [dialog, setDialog] = useState<"keys" | "search" | null>(null);
  const repos = useResource(() => api(ReposList, `/orgs/${orgSlug}/repos`), [orgSlug]);
  const repoList = repos.state === "ready" ? repos.data.repos : [];
  const trial = useResource(
    () => api(z.object({ trial: Trial.nullable() }), `/orgs/${orgSlug}/trial`),
    [orgSlug],
  );
  const role = me.orgs.find((o) => o.slug === orgSlug)?.role;
  useEffect(() => {
    // The banner is optional: without it the page works, but say why it's missing.
    if (trial.state === "error") console.warn("trial: could not load the trial summary", trial.error);
  }, [trial]);

  useEffect(() => {
    document.title = `${title} · ${orgSlug} · Lanekeeper`;
  }, [title, orgSlug]);

  // g o: overview, g r: repositories, /: search, ?: shortcuts.
  useEffect(() => {
    let g = 0;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest("input, select, textarea, [contenteditable]"))
        return;
      if (dialog) return;
      if (e.key === "?") {
        e.preventDefault();
        setDialog("keys");
      } else if (e.key === "/") {
        e.preventDefault();
        setDialog("search");
      } else if (e.key === "g") g = Date.now();
      else if (Date.now() - g < 1200 && (e.key === "o" || e.key === "r")) {
        navigate(e.key === "o" ? `/${orgSlug}` : `/${orgSlug}/repos`);
        g = 0;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [orgSlug, dialog]);

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="band">
        <a className="wordmark" href={`/${orgSlug}`} onClick={link(`/${orgSlug}`)}>
          lanekeeper
        </a>
        <label>
          <span className="visually-hidden">Organization</span>
          <select
            value={orgSlug}
            onChange={(e) => navigate(e.target.value === "+new" ? "/new" : `/${e.target.value}`)}
          >
            {me.orgs.map((o) => (
              <option key={o.slug} value={o.slug}>
                {o.name}
              </option>
            ))}
            <option value="+new">New organization…</option>
          </select>
        </label>
        <span className="spacer" />
        <button type="button" className="btn btn-small hint" onClick={() => setDialog("search")}>
          Search <kbd>/</kbd>
        </button>
        <A to="/account" className="who" title="Your account">
          {me.user.login}
        </A>
        <SignOut />
      </header>
      {trial.state === "ready" && trial.data.trial ? (
        <TrialBanner
          trial={trial.data.trial}
          orgSlug={orgSlug}
          canBuy={role === "owner" || role === "admin"}
        />
      ) : null}
      {online ? null : (
        <div className="banner" role="status">
          <span className="dot dot-wait" aria-hidden="true" />
          You're offline. The live view reconnects by itself when the network is back.
        </div>
      )}
      <div className="frame">
        <nav className="nav" aria-label="Organization">
          <ul>
            <li>
              <A to={`/${orgSlug}`}>Overview</A>
            </li>
            <li>
              <A to={`/${orgSlug}/repos`}>Repositories</A>
            </li>
            {repoList.length ? (
              <li className="sub">
                <ul>
                  {repoList.map((r) => (
                    <li key={r.id}>
                      <A to={`/${orgSlug}/repos/${r.id}`} title={r.display_name}>
                        {r.display_name}
                      </A>
                    </li>
                  ))}
                </ul>
              </li>
            ) : null}
            <li>
              <A to={`/${orgSlug}/report`}>Weekly report</A>
            </li>
            <li>
              <A to={`/${orgSlug}/usage`}>Usage and cost</A>
            </li>
            <li>
              <A to={`/${orgSlug}/policies`}>Policies</A>
            </li>
            <li>
              <A to={`/${orgSlug}/audit`}>Audit log</A>
            </li>
            <li>
              <A to={`/${orgSlug}/settings`}>Settings</A>
            </li>
            <li>
              {/* Also reached by the login in the band, which narrow screens hide. */}
              <A to="/account">Your account</A>
            </li>
          </ul>
        </nav>
        <main id="main" tabIndex={-1}>
          {children}
        </main>
      </div>
      {dialog === "keys" ? <KeysDialog onClose={() => setDialog(null)} /> : null}
      {dialog === "search" ? (
        <SearchDialog orgSlug={orgSlug} repos={repoList} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

function SignOut() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-small"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await api(Ok, "/auth/logout", { method: "POST" });
        } catch (err) {
          console.error("sign out failed", err);
        }
        window.location.assign("/signin");
      }}
    >
      Sign out
    </button>
  );
}

/** A modal <dialog> that closes on Escape and returns focus where it was when it unmounts. */
function Modal({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    const back = document.activeElement as HTMLElement | null;
    d?.showModal();
    return () => {
      d?.close();
      back?.focus();
    };
  }, []);
  return (
    // Escape fires "cancel"; closing is left to the unmount above, so React's effect re-runs can't close it.
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

function KeysDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal label="Keyboard shortcuts" onClose={onClose}>
      <h2>Keyboard shortcuts</h2>
      <dl className="keys">
        <dt>
          <kbd>g</kbd> <kbd>o</kbd>
        </dt>
        <dd>Go to the overview</dd>
        <dt>
          <kbd>g</kbd> <kbd>r</kbd>
        </dt>
        <dd>Go to repositories</dd>
        <dt>
          <kbd>/</kbd>
        </dt>
        <dd>Search repositories and pages</dd>
        <dt>
          <kbd>?</kbd>
        </dt>
        <dd>Show this list</dd>
        <dt>
          <kbd>Esc</kbd>
        </dt>
        <dd>Close a dialog or the clash panel</dd>
      </dl>
      <p style={{ marginTop: 24 }}>
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
      </p>
    </Modal>
  );
}

function SearchDialog({
  orgSlug,
  repos,
  onClose,
}: {
  orgSlug: string;
  repos: { id: string; display_name: string }[];
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const targets = [
    ...repos.map((r) => ({ label: r.display_name, to: `/${orgSlug}/repos/${r.id}` })),
    { label: "Overview", to: `/${orgSlug}` },
    { label: "Repositories", to: `/${orgSlug}/repos` },
    { label: "Settings: members, tokens, Slack, billing", to: `/${orgSlug}/settings` },
  ];
  const found = targets.filter((t) => t.label.toLowerCase().includes(q.trim().toLowerCase()));
  const go = (to: string) => {
    onClose();
    navigate(to);
  };
  return (
    <Modal label="Search" onClose={onClose}>
      <label>
        Search repositories and pages
        <input
          // biome-ignore lint/a11y/noAutofocus: the dialog exists to type into this field.
          autoFocus
          value={q}
          aria-describedby="search-help"
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setSel((s) => Math.min(s + 1, found.length - 1));
            else if (e.key === "ArrowUp") setSel((s) => Math.max(s - 1, 0));
            else if (e.key === "Enter" && found[sel]) go(found[sel].to);
            else return;
            e.preventDefault();
          }}
        />
      </label>
      <p id="search-help" className="small muted" style={{ marginTop: 6 }}>
        Arrow keys pick a result; Enter opens it.
      </p>
      <ul className="results" aria-label="Results">
        {found.map((t, i) => (
          <li key={t.to}>
            <a
              className={i === sel ? "picked" : undefined}
              href={t.to}
              onClick={(e) => {
                e.preventDefault();
                go(t.to);
              }}
            >
              {t.label}
            </a>
          </li>
        ))}
        {found.length ? null : <li className="muted">Nothing matches “{q}”.</li>}
      </ul>
    </Modal>
  );
}
