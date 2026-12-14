import React, { useEffect, useRef, useState } from "react";

// Shared with the company-site admin portal (Rochester): one dashboard implementation.
// The server scopes data by the admin's login, so this panel only ever shows AE usage.
const SCRIPT_SRC = "/company-sites/usage-dashboard.js";
let scriptPromise = null;

function loadUsageDashboard() {
  if (window.UsageDashboard) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = SCRIPT_SRC;
      el.onload = () => resolve();
      el.onerror = () => {
        scriptPromise = null;
        reject(new Error("Could not load the usage dashboard"));
      };
      document.head.appendChild(el);
    });
  }
  return scriptPromise;
}

export default function UsageDashboardPanel({ adminToken, onUnauthorized }) {
  const hostRef = useRef(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let dash = null;
    let cancelled = false;
    loadUsageDashboard()
      .then(() => {
        if (cancelled || !hostRef.current) return;
        dash = window.UsageDashboard.mount(hostRef.current, {
          apiOrigin: "",
          token: adminToken,
          brand: "Advanced Energy",
          onUnauthorized,
        });
      })
      .catch((err) => setError(err.message));
    return () => {
      cancelled = true;
      if (dash) dash.destroy();
    };
    // Re-mount only when the admin session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminToken]);

  return (
    <main className="ae-admin-main-container">
      {error && <div className="ae-admin-error-box">{error}</div>}
      <div ref={hostRef} />
    </main>
  );
}
