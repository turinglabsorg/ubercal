/** The page where a person lets an app (an AI agent such as Cora) use their ubercal, and the page that says a request cannot go on. */
const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function page(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
  <title>${escape(title)} · ubercal</title>
  <meta name="robots" content="noindex">
  <meta name="theme-color" content="#fffaf0" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#121117" media="(prefers-color-scheme: dark)">
  <script src="/static/theme.js"></script>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/static/site.css">
</head>
<body class="consent-page">
  <svg width="0" height="0" class="sr" aria-hidden="true">
    <symbol id="i-mark" viewBox="0 0 30 34"><g fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="15" y1="2" x2="15" y2="16"/><line x1="15" y1="16" x2="3" y2="31"/><line x1="15" y1="16" x2="27" y2="31"/></g></symbol>
  </svg>
  <div class="wrap">
    <header class="bar">
      <a class="crumb" href="/"><svg aria-hidden="true"><use href="#i-mark"/></svg> fluxkit <span>/</span> <strong>ubercal</strong></a>
    </header>
    <main class="consent">
${body}
    </main>
  </div>
</body>
</html>
`;
}

/** Allow or deny: the request travels signed in a hidden field, so the page holds no state of its own. */
export function consentPage({ clientName, redirectHost, email, request, canAdd }) {
  return page(`Allow ${clientName}`, `      <section class="panel consent-card" aria-labelledby="consent-title">
        <div class="panel-head"><h2 id="consent-title"><b>app</b> connect to ubercal</h2></div>
        <div class="consent-body">
          <p class="consent-who"><strong>${escape(clientName)}</strong> <span>${escape(redirectHost)}</span></p>
          <p class="consent-lede">wants to use your ubercal as <strong>${escape(email)}</strong>, for as long as you leave it connected. It can:</p>
          <ul class="consent-list">
            <li><span class="consent-tag read">read</span>the Google accounts, calendars and links you merged, your share links and booking pages</li>
            <li><span class="consent-tag read">read</span>the events of your merged calendar, your free time and your bookings</li>
            <li><span class="consent-tag sync">sync</span>read your calendars again before the next pass</li>
            <li><span class="consent-tag write">add</span>${canAdd ? "add events to Google calendars you own, through the accounts that let ubercal add events" : "add events to Google calendars you own, once an account lets ubercal add events"}</li>
          </ul>
          <p class="consent-note">It cannot change your accounts, calendars, links or pages, and ubercal asks Google for nothing new. Remove it from the app at any time.</p>
          <form class="consent-actions" method="post" action="/oauth/authorize">
            <input type="hidden" name="request" value="${escape(request)}">
            <button class="btn quiet" type="submit" name="decision" value="deny">Cancel</button>
            <button class="btn primary" type="submit" name="decision" value="allow">Allow</button>
          </form>
        </div>
      </section>`);
}

export function problemPage(message) {
  return page("Cannot connect", `      <section class="panel consent-card" aria-labelledby="consent-title">
        <div class="panel-head"><h2 id="consent-title"><b>!</b> cannot connect</h2></div>
        <div class="consent-body"><p class="consent-lede">${escape(message)}</p><p class="consent-actions"><a class="btn" href="/app">Open ubercal</a></p></div>
      </section>`);
}
