import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { loginRouteFor } from "./workbench-navigation";
import { AuthCard, AuthPending, PasswordField, StaticAuthCard, useAuthPage } from "./auth-page-ui";
import { usernameHint, usernameError, passwordError, displayNameError } from "./auth-validation";

export default function AuthRegisterPage() {
  return import.meta.env.VITE_WORKBENCH_MODE === "enabled" ? <RegisterForm /> : <StaticAuthCard register />;
}
function RegisterForm() {
  const { state, safeNext, submitting, disabled, error, submit } = useAuthPage();
  const [username, setUsername] = useState(""), [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState(""), [confirmPassword, setConfirmPassword] = useState(""), [attempted, setAttempted] = useState(false);
  const usernameIssue = usernameError(username), displayIssue = displayNameError(displayName), passwordIssue = passwordError(password);
  const confirmIssue = !confirmPassword ? "请再次输入密码。" : password !== confirmPassword ? "两次输入的密码不一致。" : "";
  const shownUsernameIssue = username || attempted ? usernameIssue : "";
  function register(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    setAttempted(true);
    if (usernameIssue || displayIssue || passwordIssue || confirmIssue) {
      const field = usernameIssue ? "username" : displayIssue ? "name" : passwordIssue ? "password" : "confirm";
      document.getElementById("register-" + field)?.focus();
      return;
    }
    void submit(state => state.registerLocal(username, password, displayName.trim() || undefined));
  }
  return <AuthCard title="创建账号">
    <AuthPending state={state} />
    <form className="auth-form" aria-label="注册账号" onSubmit={register} noValidate>
      <div className="auth-field"><label htmlFor="register-username">用户名</label><input id="register-username" name="username" autoComplete="username" required value={username} disabled={submitting} autoCapitalize="none" spellCheck={false}
        aria-invalid={!!shownUsernameIssue} aria-describedby={shownUsernameIssue ? "register-username-error" : "register-username-hint"} onChange={event => setUsername(event.target.value)} />
        {!shownUsernameIssue && <small id="register-username-hint" className="auth-hint">{usernameHint}</small>}{shownUsernameIssue && <p id="register-username-error" className="auth-field-error" role="alert">{shownUsernameIssue}</p>}</div>
      <div className="auth-field"><label htmlFor="register-name">显示名称（选填）</label><input id="register-name" name="displayName" autoComplete="name" value={displayName} disabled={submitting}
        aria-invalid={!!displayIssue} aria-describedby={displayIssue ? "register-name-error" : "register-name-hint"} onChange={event => setDisplayName(event.target.value)} />
        {!displayIssue && <small id="register-name-hint" className="auth-hint">留空默认使用用户名</small>}{displayIssue && <p id="register-name-error" className="auth-field-error" role="alert">{displayIssue}</p>}</div>
      <PasswordField id="register-password" label="密码" value={password} onChange={setPassword} autoComplete="new-password" disabled={submitting} hint="8–128 个字符，保留首尾空格" error={password || attempted ? passwordIssue : ""} />
      <PasswordField id="register-confirm" label="确认密码" value={confirmPassword} onChange={setConfirmPassword} autoComplete="new-password" disabled={submitting} error={confirmPassword || attempted ? confirmIssue : ""} />
      {error && <p className="auth-notice auth-error" role="alert">{error}</p>}
      <button className="auth-button auth-primary" type="submit" disabled={disabled}>{submitting ? "正在注册…" : "注册并登录"}</button>
    </form>
    <p className="auth-footer">已有账号？ <Link to={loginRouteFor(safeNext)}>返回登录</Link></p>
  </AuthCard>;
}
