import React, { useState } from "react";
import AeIcon from "../AeIcon";

export default function AdminLogin({ onLoginSuccess, onBackToSearch }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!email || !password || loading) return;

    setLoading(true);
    setError(null);

    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to log in as administrator");
      }

      if (data.token) {
        localStorage.setItem("ae_admin_token", data.token);
        onLoginSuccess(data.token, data.admin);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="ae-admin-login-wrapper">
      <div className="ae-admin-login-card">
        <div className="ae-admin-card-header">
          <div className="ae-admin-badge-icon">
            <AeIcon name="config" size={28} />
          </div>
          <h2 className="ae-admin-login-title">Admin Portal</h2>
          <p className="ae-admin-login-subtitle">
            Authenticated access for telemetry analytics, cache proofs, and crawler controls.
          </p>
        </div>

        {error && (
          <div className="ae-admin-error-banner">
            <AeIcon name="alert-circle" size={16} />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="ae-admin-form">
          <div className="ae-admin-form-group">
            <label htmlFor="admin-email">Admin Email</label>
            <input
              id="admin-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Enter admin email"
              autoComplete="off"
              required
            />
          </div>

          <div className="ae-admin-form-group">
            <label htmlFor="admin-password">Password</label>
            <input
              id="admin-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              autoComplete="new-password"
              required
            />
          </div>

          <div className="ae-admin-actions">
            <button type="submit" disabled={loading} className="ae-admin-btn-primary">
              {loading ? "Authenticating..." : "Login to Admin Dashboard"}
            </button>
            <button
              type="button"
              onClick={onBackToSearch}
              className="ae-admin-btn-secondary"
            >
              ← Return to AI Search Engine
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
