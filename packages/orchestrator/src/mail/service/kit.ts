/**
 * `/v1/kit.js`: progressive enhancement for any site's form. Without it a form
 * still posts and the service answers with a 303; with it the form posts JSON,
 * shows each error in its slot and swaps in the thank-you element.
 *
 * The page's markup:
 *   <form data-mail-form action="https://{service}/v1/forms/{client}/{form}" method="post">
 *     <input name="email"> <p data-mail-error="email" hidden></p>
 *     <p data-mail-error="_form" hidden></p>
 *     <button type="submit">Send</button>
 *   </form>
 *   <div data-mail-thanks hidden>Thank you.</div>
 *
 * On load it reads the form's description (`GET` on the same URL) and renders
 * the anti-abuse widget just before the submit button when the client has one
 * (`data-captcha-sitekey` on the form works too). Messages are short generic
 * English; a page may override any of them with `data-mail-msg-{key}` on the
 * form (`data-mail-msg-required="Pflichtfeld"`). It never writes HTML: every
 * message goes in as text.
 */
export const KIT_JS = `/* orchestrator mail kit v1 */
(function () {
  "use strict";
  var TS = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__orchestratorMailTs";
  var MSG = {
    required: "This field is required.",
    invalid: "Please check this value.",
    too_long: "This is too long.",
    work_email: "Please use your work email address.",
    RATE_LIMITED: "Too many requests. Please try again later.",
    QUOTA_EXCEEDED: "We cannot take more requests today. Please try again tomorrow.",
    CAPTCHA_FAILED: "Please complete the check and try again.",
    ORIGIN_NOT_ALLOWED: "This form cannot be sent from this page.",
    LISTS_UNAVAILABLE: "Sign-up is not available right now.",
    LIST_NOT_ENABLED: "Sign-up is not open yet.",
    error: "Something went wrong. Please try again."
  };
  var queue = [];
  var loading = false;

  function msg(form, key) {
    return form.getAttribute("data-mail-msg-" + key.toLowerCase().replace(/_/g, "-")) || MSG[key] || MSG.error;
  }
  function slot(form, name) {
    var all = form.querySelectorAll("[data-mail-error]");
    for (var i = 0; i < all.length; i++) if (all[i].getAttribute("data-mail-error") === name) return all[i];
    return null;
  }
  function submitButton(form) {
    return form.querySelector("button[type=submit], input[type=submit], button:not([type])");
  }
  function clearErrors(form) {
    var all = form.querySelectorAll("[data-mail-error]");
    for (var i = 0; i < all.length; i++) { all[i].textContent = ""; all[i].hidden = true; }
    var bad = form.querySelectorAll("[aria-invalid]");
    for (var j = 0; j < bad.length; j++) bad[j].removeAttribute("aria-invalid");
  }
  function showError(form, field, text) {
    var input = field ? form.elements.namedItem(field) : null;
    if (input && input.setAttribute) input.setAttribute("aria-invalid", "true");
    var el = (field && slot(form, field)) || slot(form, "_form");
    if (!el) {
      el = document.createElement("p");
      el.setAttribute("data-mail-error", "_form");
      el.setAttribute("role", "alert");
      var btn = submitButton(form);
      if (btn && btn.parentNode) btn.parentNode.insertBefore(el, btn); else form.appendChild(el);
    }
    el.textContent = text;
    el.hidden = false;
    if (input && input.focus) input.focus();
  }
  function errorText(form, err) {
    var d = err && err.details;
    if (err && err.code === "INVALID_FIELD" && d && d.reason) return msg(form, d.reason);
    return msg(form, (err && err.code) || "error");
  }
  function thanks(form) {
    var scope = form.parentNode;
    var el = scope ? scope.querySelector("[data-mail-thanks]") : null;
    if (!el) return;
    form.hidden = true;
    el.hidden = false;
    if (el.focus) { el.setAttribute("tabindex", "-1"); el.focus(); }
  }

  function renderWidget(form, sitekey) {
    if (form.__mailWidget !== undefined) return;
    form.__mailWidget = null;
    var box = document.createElement("div");
    box.setAttribute("data-mail-captcha", "");
    var btn = submitButton(form);
    if (btn && btn.parentNode) btn.parentNode.insertBefore(box, btn); else form.appendChild(box);
    queue.push(function () { form.__mailWidget = window.turnstile.render(box, { sitekey: sitekey }); });
    if (window.turnstile) return flush();
    if (loading) return;
    loading = true;
    window.__orchestratorMailTs = flush;
    var s = document.createElement("script");
    s.src = TS;
    s.async = true;
    s.defer = true;
    document.head.appendChild(s);
  }
  function flush() {
    while (queue.length) queue.shift()();
  }
  function resetWidget(form) {
    if (window.turnstile && form.__mailWidget) window.turnstile.reset(form.__mailWidget);
  }

  function enhance(form) {
    if (form.__mailKit) return;
    form.__mailKit = true;
    var attr = form.getAttribute("data-captcha-sitekey");
    if (attr) renderWidget(form, attr);
    fetch(form.action, { headers: { Accept: "application/json" }, credentials: "omit" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && d.captchaSiteKey) renderWidget(form, d.captchaSiteKey); })
      .catch(function () {});

    form.addEventListener("submit", function (e) {
      if (!window.fetch || !window.JSON) return;
      e.preventDefault();
      clearErrors(form);
      var data = {};
      var fd = new FormData(form);
      fd.forEach(function (v, k) { if (typeof v === "string" && !(k in data)) data[k] = v; });
      var btn = submitButton(form);
      if (btn) btn.disabled = true;
      fetch(form.action, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(data),
        credentials: "omit",
        mode: "cors"
      }).then(function (r) {
        if (btn) btn.disabled = false;
        if (r.ok) return thanks(form);
        return r.json().catch(function () { return null; }).then(function (b) {
          var err = b && b.error;
          showError(form, err && err.details && err.details.field, errorText(form, err));
          resetWidget(form);
        });
      }, function () {
        if (btn) btn.disabled = false;
        form.submit();
      });
    });
  }

  function fromQuery() {
    var q = new URLSearchParams(location.search);
    var code = q.get("mail_error");
    if (!code) return;
    var form = document.querySelector("form[data-mail-form]");
    if (!form) return;
    var field = q.get("field");
    var reason = q.get("reason");
    showError(form, field, reason ? msg(form, reason) : msg(form, code));
  }

  function start() {
    var forms = document.querySelectorAll("form[data-mail-form]");
    for (var i = 0; i < forms.length; i++) enhance(forms[i]);
    fromQuery();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
`;
