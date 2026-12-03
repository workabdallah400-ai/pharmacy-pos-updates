import React, { useState, useEffect, useRef } from 'react';
import {
  Eye, EyeOff, LogIn, Database, Sparkles, CheckCircle2,
  Crown, Stethoscope, User, Lock, AlertCircle, RefreshCw, KeyRound
} from 'lucide-react';
import { sqliteService } from '../db/sqliteService';
import { getMachineId, getLicenseRecoveryHash } from '../utils/licenseManager';

export function LoginScreen({ onLoginSuccess }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [isSuccess, setIsSuccess] = useState(false);
  const [dbReady, setDbReady] = useState(false);
  const [recentUsers, setRecentUsers] = useState([]);
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [isResetting, setIsResetting] = useState(false);
  const [showResetNewPass, setShowResetNewPass] = useState(false);
  const [showResetConfirmPass, setShowResetConfirmPass] = useState(false);

  const usernameRef = useRef(null);

  // Initialize SQLite & load cached users list (names only, no passwords)
  useEffect(() => {
    let alive = true;
    const init = async () => {
      try {
        await sqliteService.init();
        if (!alive) return;
        setDbReady(true);
        // Load users for quick-select tiles (only public info)
        const users = await sqliteService.getUsers();
        if (alive) setRecentUsers(users.filter(u => u.is_active));
      } catch (e) {
        console.warn('DB init error in login:', e);
        if (alive) setDbReady(true); // still show form
      }
    };
    init();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (dbReady && usernameRef.current) {
      usernameRef.current.focus();
    }
  }, [dbReady]);

  const handleLogin = async (e) => {
    e?.preventDefault();
    if (!username.trim()) {
      setErrorMessage('يرجى إدخال اسم المستخدم');
      usernameRef.current?.focus();
      return;
    }
    if (!password) {
      setErrorMessage('يرجى إدخال كلمة المرور');
      return;
    }
    setIsLoading(true);
    setErrorMessage('');
    try {
      const result = await sqliteService.loginUser(username.trim(), password);
      if (result.success) {
        setFailedAttempts(0);
        setIsSuccess(true);
        setTimeout(() => {
          onLoginSuccess(result.user);
        }, 500);
      } else {
        setFailedAttempts(prev => prev + 1);
        setErrorMessage(result.error || 'بيانات الدخول غير صحيحة');
        setPassword('');
      }
    } catch (err) {
      setErrorMessage('حدث خطأ أثناء تسجيل الدخول. حاول مجدداً.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRecoveryReset = async (e) => {
    e?.preventDefault();
    setRecoveryError('');
    if (!recoveryCode.trim()) {
      setRecoveryError('يرجى إدخال كود إعادة تعيين كلمة السر.');
      return;
    }
    if (!newPassword) {
      setRecoveryError('يرجى إدخال كلمة المرور الجديدة.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setRecoveryError('كلمة المرور الجديدة وتأكيدها غير متطابقتين.');
      return;
    }

    setIsResetting(true);
    try {
      const res = await sqliteService.resetPasswordWithRecoveryCode({
        username: username.trim(),
        recoveryCode: recoveryCode.trim(),
        newPassword,
        machineId: getMachineId(),
        expectedRkh: getLicenseRecoveryHash()
      });
      if (!res.success) {
        setRecoveryError(res.error || 'تعذر إعادة تعيين كلمة المرور.');
        return;
      }

      const loginRes = await sqliteService.loginUser(res.username, newPassword);
      if (loginRes.success) {
        setFailedAttempts(0);
        setRecoveryCode('');
        setNewPassword('');
        setConfirmNewPassword('');
        setRecoveryError('');
        setIsSuccess(true);
        onLoginSuccess(loginRes.user);
      } else {
        setRecoveryError(loginRes.error || 'تم تغيير كلمة المرور، يرجى تسجيل الدخول.');
      }
    } catch (err) {
      setRecoveryError('حدث خطأ أثناء إعادة تعيين كلمة المرور. حاول مجدداً.');
    } finally {
      setIsResetting(false);
    }
  };

  const handleQuickSelect = (user) => {
    setUsername(user.username);
    setPassword('');
    setErrorMessage('');
    setFailedAttempts(0);
    setRecoveryCode('');
    setNewPassword('');
    setConfirmNewPassword('');
    setRecoveryError('');
    setTimeout(() => {
      document.getElementById('login-password-input')?.focus();
    }, 50);
  };

  const roleIcon = (role) => {
    if (role === 'admin') return <Crown className="w-4 h-4 text-amber-400" />;
    return <Stethoscope className="w-4 h-4 text-teal-400" />;
  };

  const roleLabel = (role) => {
    if (role === 'admin') return 'المالك / المدير العام';
    if (role === 'pharmacist') return 'مدير صيدلية';
    return 'موظف';
  };

  return (
    <div className="relative min-h-screen w-full flex flex-col justify-between items-center bg-[#0B1220] text-slate-100 overflow-hidden px-4 py-8 font-cairo" dir="rtl">
      {/* Ambient glows */}
      <div className="absolute -top-40 -right-40 w-96 h-96 bg-teal-500/10 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-40 -left-40 w-96 h-96 bg-blue-600/10 rounded-full blur-3xl pointer-events-none" />

      {/* Logo Header */}
      <header className="relative z-10 flex flex-col items-center text-center mt-2">
        <div className="inline-flex items-center justify-center p-3.5 rounded-2xl bg-gradient-to-br from-teal-500/20 via-teal-500/10 to-transparent border border-teal-500/30 shadow-glow-teal mb-3">
          <span className="text-3xl select-none">💊</span>
        </div>
        <h1 className="text-3xl font-extrabold tracking-tight text-white flex items-center gap-2">
          صيدليتي <span className="text-teal-400 font-medium text-xl">| إدارة نقاط البيع</span>
        </h1>
        <p className="text-slate-400 text-sm mt-1 flex items-center gap-1.5 font-medium">
          <Sparkles className="w-4 h-4 text-teal-400" />
          سجّل دخولك لبدء الوردية والعمل على النظام
        </p>
      </header>

      {/* Login Card */}
      <main className="relative z-10 w-full max-w-md my-auto space-y-4">

        {/* Quick User Select Tiles */}
        {recentUsers.length > 0 && (
          <div>
            <p className="text-xs text-slate-400 font-bold mb-2 text-center">اختر حسابك للدخول السريع:</p>
            <div className="grid grid-cols-3 gap-2">
              {recentUsers.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => handleQuickSelect(u)}
                  className={`p-3 rounded-2xl border text-center transition-all flex flex-col items-center gap-1.5 cursor-pointer ${
                    username === u.username
                      ? 'bg-teal-500/15 border-teal-500/60 shadow-glow-teal'
                      : 'bg-[#17233A]/60 border-[#23324D] hover:border-teal-500/40 hover:bg-[#17233A]'
                  }`}
                >
                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                    u.role === 'admin' ? 'bg-amber-500/20 border border-amber-500/30' : 'bg-teal-500/20 border border-teal-500/30'
                  }`}>
                    {roleIcon(u.role)}
                  </div>
                  <div className="text-[11px] font-bold text-white truncate w-full">{u.full_name.split(' ')[0]}</div>
                  <div className={`text-[10px] px-1.5 py-0.5 rounded-md font-medium ${
                    u.role === 'admin' ? 'text-amber-300 bg-amber-500/10' : 'text-teal-300 bg-teal-500/10'
                  }`}>
                    {roleLabel(u.role)}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Login Form */}
        <div className="bg-[#111A2B] border border-[#23324D] rounded-3xl p-6 shadow-card-dark">
          <form onSubmit={handleLogin} className="space-y-4">

            {/* Username Field */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-300">
                اسم المستخدم (Username)
              </label>
              <div className="relative">
                <div className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400">
                  <User className="w-4 h-4" />
                </div>
                <input
                  ref={usernameRef}
                  type="text"
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    setErrorMessage('');
                    setRecoveryError('');
                  }}
                  placeholder="أدخل اسم المستخدم..."
                  autoComplete="username"
                  className="w-full bg-[#0B1220] border border-[#23324D] focus:border-teal-400 rounded-xl pr-10 pl-4 py-3 text-sm text-white font-medium focus:outline-none focus:ring-1 focus:ring-teal-500/30 placeholder:text-slate-400 transition-colors"
                  disabled={isLoading || isSuccess}
                />
              </div>
            </div>

            {/* Password Field */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-300">
                كلمة المرور (Password)
              </label>
              <div className="relative">
                <div className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400">
                  <Lock className="w-4 h-4" />
                </div>
                <input
                  id="login-password-input"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setErrorMessage(''); }}
                  placeholder="أدخل كلمة المرور..."
                  autoComplete="current-password"
                  className="w-full bg-[#0B1220] border border-[#23324D] focus:border-teal-400 rounded-xl pr-10 pl-11 py-3 text-sm text-white font-medium focus:outline-none focus:ring-1 focus:ring-teal-500/30 placeholder:text-slate-400 transition-colors"
                  disabled={isLoading || isSuccess}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-teal-400 transition-colors"
                  aria-label={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                  aria-pressed={showPassword}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {/* Error / Success Message */}
            <div className="min-h-[24px] space-y-1.5">
              {errorMessage && (
                <div className="flex items-center gap-2 text-rose-400 text-xs font-medium bg-rose-500/10 border border-rose-500/30 px-3 py-2 rounded-xl">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{errorMessage}</span>
                </div>
              )}
              {isSuccess && (
                <div className="flex items-center gap-2 text-emerald-400 text-xs font-bold justify-center">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>تم التحقق بنجاح! جاري تحميل النظام...</span>
                </div>
              )}
            </div>

            {/* Login Button */}
            <button
              type="submit"
              disabled={isLoading || isSuccess || !dbReady}
              className={`w-full py-3.5 rounded-2xl font-black text-sm flex items-center justify-center gap-2.5 transition-all shadow-lg cursor-pointer ${
                isSuccess
                  ? 'bg-emerald-600 text-white shadow-emerald-900/30'
                  : 'bg-gradient-to-l from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 text-white shadow-teal-900/30 disabled:opacity-50 disabled:cursor-not-allowed'
              }`}
            >
              {isLoading ? (
                <RefreshCw className="w-5 h-5 animate-spin" />
              ) : isSuccess ? (
                <CheckCircle2 className="w-5 h-5" />
              ) : (
                <LogIn className="w-5 h-5" />
              )}
              <span>
                {isLoading ? 'جاري التحقق...' : isSuccess ? 'تم الدخول بنجاح ✓' : 'تسجيل الدخول إلى النظام'}
              </span>
            </button>

          </form>
        </div>

        {/* Standalone Recovery Code Card after 3 failed password attempts */}
        {failedAttempts >= 3 && !isSuccess && (
          <div className="bg-[#111A2B] border border-amber-500/40 rounded-3xl p-5 shadow-card-dark space-y-4">
            <div className="flex items-start gap-2.5 bg-amber-500/10 border border-amber-500/30 text-amber-200 px-3.5 py-2.5 rounded-2xl text-xs font-bold leading-relaxed">
              <KeyRound className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>تم إدخال كلمة المرور 3 مرات بشكل غير صحيح — أدخل كود إعادة تعيين كلمة السر الخاص بالصيدلية</span>
            </div>

            <form onSubmit={handleRecoveryReset} className="space-y-3">
              <div className="space-y-1.5">
                <label htmlFor="recovery-code-input" className="block text-xs font-bold text-slate-300">
                  كود إعادة تعيين كلمة السر
                </label>
                <input
                  id="recovery-code-input"
                  type="text"
                  value={recoveryCode}
                  onChange={(e) => { setRecoveryCode(e.target.value); setRecoveryError(''); }}
                  placeholder="أدخل كود إعادة تعيين كلمة السر..."
                  className="w-full bg-[#0B1220] border border-[#23324D] focus:border-amber-400 rounded-xl px-4 py-2.5 text-sm text-white font-medium focus:outline-none focus:ring-1 focus:ring-amber-500/30 placeholder:text-slate-400 transition-colors"
                  disabled={isResetting}
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="recovery-new-password" className="block text-xs font-bold text-slate-300">
                  كلمة المرور الجديدة
                </label>
                <div className="relative">
                  <input
                    id="recovery-new-password"
                    type={showResetNewPass ? 'text' : 'password'}
                    value={newPassword}
                    onChange={(e) => { setNewPassword(e.target.value); setRecoveryError(''); }}
                    placeholder="أدخل كلمة المرور الجديدة..."
                    autoComplete="new-password"
                    className="w-full bg-[#0B1220] border border-[#23324D] focus:border-amber-400 rounded-xl pr-4 pl-11 py-2.5 text-sm text-white font-medium focus:outline-none focus:ring-1 focus:ring-amber-500/30 placeholder:text-slate-400 transition-colors"
                    disabled={isResetting}
                  />
                  <button
                    type="button"
                    onClick={() => setShowResetNewPass((prev) => !prev)}
                    className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-amber-400 transition-colors"
                    aria-label="إظهار أو إخفاء كلمة المرور الجديدة"
                    aria-pressed={showResetNewPass}
                  >
                    {showResetNewPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="recovery-confirm-password" className="block text-xs font-bold text-slate-300">
                  تأكيد كلمة المرور الجديدة
                </label>
                <div className="relative">
                  <input
                    id="recovery-confirm-password"
                    type={showResetConfirmPass ? 'text' : 'password'}
                    value={confirmNewPassword}
                    onChange={(e) => { setConfirmNewPassword(e.target.value); setRecoveryError(''); }}
                    placeholder="أعد إدخال كلمة المرور الجديدة..."
                    autoComplete="new-password"
                    className="w-full bg-[#0B1220] border border-[#23324D] focus:border-amber-400 rounded-xl pr-4 pl-11 py-2.5 text-sm text-white font-medium focus:outline-none focus:ring-1 focus:ring-amber-500/30 placeholder:text-slate-400 transition-colors"
                    disabled={isResetting}
                  />
                  <button
                    type="button"
                    onClick={() => setShowResetConfirmPass((prev) => !prev)}
                    className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-amber-400 transition-colors"
                    aria-label="إظهار أو إخفاء تأكيد كلمة المرور"
                    aria-pressed={showResetConfirmPass}
                  >
                    {showResetConfirmPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {recoveryError && (
                <div className="flex items-center gap-2 text-rose-400 text-xs font-medium bg-rose-500/10 border border-rose-500/30 px-3 py-2 rounded-xl">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{recoveryError}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={isResetting}
                className="w-full py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition-all shadow-lg cursor-pointer bg-gradient-to-l from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-white shadow-amber-900/30 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isResetting ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <KeyRound className="w-4 h-4" />
                )}
                <span>{isResetting ? 'جاري التعيين والدخول...' : 'تعيين كلمة المرور والدخول'}</span>
              </button>
            </form>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="relative z-10 w-full max-w-md flex items-center justify-between text-xs text-slate-400 bg-[#111A2B]/80 backdrop-blur border border-[#23324D] px-4 py-2.5 rounded-2xl shadow-sm">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
          </span>
          <span className="text-slate-300 font-medium">قاعدة البيانات: {dbReady ? 'متصلة محلياً 100%' : 'جاري الاتصال...'}</span>
        </div>
        <div className="flex items-center gap-1 text-[11px] text-teal-400/90 font-medium">
          <Database className="w-3.5 h-3.5" />
          <span>SQLite Native</span>
        </div>
      </footer>
    </div>
  );
}
