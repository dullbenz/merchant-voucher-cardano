"use strict";
document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("demo-login");
  const panel = document.getElementById("demo-access");
  const status = document.getElementById("demo-status");
  const open = () => {
    panel.hidden = true;
    document.querySelector("main").hidden = false;
    document.dispatchEvent(new Event("sealdraw-demo-open"));
  };
  fetch("/api/demo?route=session", { cache: "no-store" }).then(async res => {
    if (res.ok) open();
    else if (res.status === 503) status.textContent = (await res.json()).error;
  }).catch(() => {});
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const code = new FormData(form).get("code");
    form.reset();
    status.textContent = "Checking the demo code…";
    try {
      const res = await fetch("/api/demo?route=session", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code })
      });
      if (!res.ok) throw Error((await res.json()).error);
      open();
    } catch (e) { status.textContent = e.message || "The lab is unavailable."; }
  });
});
