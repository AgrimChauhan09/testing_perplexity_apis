import React, { useState, useEffect } from "react";
import AeIcon from "../AeIcon";
import { GUEST_QUESTION_LIMIT } from "../../hooks/usePerplexitySearch";

export default function AuthModal({ isOpen, onClose, onAuthSuccess }) {
  const [mode, setMode] = useState("signup"); // "signup" | "login"
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (isOpen) {
      setFirstName("");
      setLastName("");
      setEmail("");
      setPassword("");
      setError("");
      setMode("signup");
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSwitchMode = (newMode) => {
    setMode(newMode);
    setFirstName("");
    setLastName("");
    setEmail("");
    setPassword("");
    setError("");
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (mode === "signup" && (!firstName.trim() || !lastName.trim())) {
      setError("First name and last name are required.");
      return;
    }
    if (!email || !password) {
      setError("Please fill in all fields.");
      return;
    }

    setLoading(true);
    setError("");

    const endpoint = mode === "signup" ? "/api/auth/signup" : "/api/auth/login";
    const payload =
      mode === "signup"
        ? { email: email.trim(), password, firstName: firstName.trim(), lastName: lastName.trim() }
        : { email: email.trim(), password };

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || "Authentication failed. Please try again.");
      }

      if (data.token) {
        localStorage.setItem("ae_auth_token", data.token);
        if (data.user?.email) {
          localStorage.setItem("ae_user_email", data.user.email);
        }
      }

      setFirstName("");
      setLastName("");
      setEmail("");
      setPassword("");
      setError("");

      if (onAuthSuccess) {
        await onAuthSuccess(data);
      }
      onClose();
    } catch (err) {
      setError(err.message || "An unexpected error occurred.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="ae-auth-modal-overlay" onClick={onClose}>
      <div className="ae-auth-modal-card" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="ae-auth-modal-close"
          onClick={onClose}
          aria-label="Close modal"
        >
          ✕
        </button>

        <div className="ae-auth-modal-header">
          <h2>{mode === "signup" ? "Create an Account" : "Welcome Back"}</h2>
          <p className="ae-auth-subtext">
            You've reached your free {GUEST_QUESTION_LIMIT} guest questions limit. Sign in or create an account.
          </p>
        </div>

        <div className="ae-auth-tabs">
          <button
            type="button"
            className={`ae-auth-tab ${mode === "signup" ? "ae-auth-tab-active" : ""}`}
            onClick={() => handleSwitchMode("signup")}
          >
            Sign Up
          </button>
          <button
            type="button"
            className={`ae-auth-tab ${mode === "login" ? "ae-auth-tab-active" : ""}`}
            onClick={() => handleSwitchMode("login")}
          >
            Sign In
          </button>
        </div>

        {error && <div className="ae-auth-error">{error}</div>}

        <form onSubmit={handleSubmit} className="ae-auth-form">
          {mode === "signup" && (
            <div className="ae-auth-row">
              <div className="ae-auth-field flex-1">
                <label htmlFor="ae-auth-firstname">First Name</label>
                <input
                  id="ae-auth-firstname"
                  type="text"
                  required
                  placeholder="First name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  autoComplete="off"
                />
              </div>
              <div className="ae-auth-field flex-1">
                <label htmlFor="ae-auth-lastname">Last Name</label>
                <input
                  id="ae-auth-lastname"
                  type="text"
                  required
                  placeholder="Last name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  autoComplete="off"
                />
              </div>
            </div>
          )}

          <div className="ae-auth-field">
            <label htmlFor="ae-auth-email">Email Address</label>
            <input
              id="ae-auth-email"
              type="email"
              required
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="off"
            />
          </div>

          <div className="ae-auth-field">
            <label htmlFor="ae-auth-password">Password</label>
            <input
              id="ae-auth-password"
              type="password"
              required
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
          </div>

          <button
            type="submit"
            className="ae-auth-submit-btn"
            disabled={loading}
          >
            {loading ? (
              <span>Processing...</span>
            ) : (
              <span>{mode === "signup" ? "Sign Up & Continue" : "Sign In & Continue"}</span>
            )}
          </button>
        </form>

        <div className="ae-auth-footer">
          {mode === "signup" ? (
            <p>
              Already have an account?{" "}
              <button
                type="button"
                className="ae-auth-link"
                onClick={() => handleSwitchMode("login")}
              >
                Sign In
              </button>
            </p>
          ) : (
            <p>
              Don't have an account?{" "}
              <button
                type="button"
                className="ae-auth-link"
                onClick={() => handleSwitchMode("signup")}
              >
                Sign Up
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
