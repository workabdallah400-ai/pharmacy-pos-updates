import React, { useState, useEffect, useRef } from 'react';
import {
  Eye, EyeOff, LogIn, Database, Sparkles, CheckCircle2,
  Crown, Stethoscope, User, Lock, AlertCircle, RefreshCw, KeyRound, Copy, X
} from 'lucide-react';
import { sqliteService } from '../db/sqliteService';
import { getMachineId } from '../utils/licenseManager';

export function LoginScreen({ onLoginSuccess }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [isSuccess, setIsSuccess] = useState(false);
  const [dbReady, setDbReady] = useState(false);
  const [recentUsers, setRecentUsers] = useState([]);

  // Offline Developer-Signed Password Reset Modal State
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetToken, setResetToken] = useState('');
  const [resetNewPass, setResetNewPass] = useState('');
  const [resetConfirmPass, setResetConfirmPass] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');
  const [resetSuccessMsg, setResetSuccessMsg] = useState('');
  const [copiedMachineId, setCopiedMachineId] = useState(false);
  const machineId = getMachineId();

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
        setIsSuccess(true);
        setTimeout(() => {
          onLoginSuccess(result.user);
        }, 500);
      } else {
        setErrorMessage(result.error || 'بيانات الدخول غير صحيحة');
        setPassword('');
      }
    } catch (err) {
      setErrorMessage('حدث خطأ أثناء تسجيل الدخول. حاول مجدداً.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleQuickSelect = (user) => {
    setUsername(user.username);
    setPassword('');
    setErrorMessage('');
    setTimeout(() => {
      document.getElementById('login-password-input')?.focus();
    }, 50);
  };

  const selectedUserObj = recentUsers.find((u) => u.username === username.trim()) || null;

  const handleCopyMachineId = async () => {
    try {
      await navigator.clipboard.writeText(machineId);
      setCopiedMachineId(true);
      setTimeout(() => setCopiedMachineId(false), 2000);
    } catch (_) {}
  };

  const handleDeveloperPasswordReset = async (e) => {
    e?.preventDefault();
    setResetError('');
    if (!resetToken.trim()) {
      setResetError('يرجى لصق كود إعادة التعيين المرسل من الدعم الفني (يبدأ بـ LIC2.).');
      return;
    }
    if (!resetNewPass || resetNewPass.length < 6) {
      setResetError('كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.');
      return;
    }
    if (resetNewPass !== resetConfirmPass) {
      setResetError('كلمتا المرور غير متطابقتين.');
      return;
    }

    setResetBusy(true);
    try {
      const res = await sqliteService.resetPasswordWithDeveloperToken({
        username: username.trim(),
        token: resetToken.trim(),
        newPassword: resetNewPass,
        machineId
      });
      if (res.success) {
        if (res.username) setUsername(res.username);
        setPassword('');
        setResetToken('');
        setResetNewPass('');
        setResetConfirmPass('');
        setShowResetModal(false);
        setResetSuccessMsg(res.message || 'تم إعادة تعيين كلمة المرور بنجاح! سجّل الدخول الآن.');
        setErrorMessage('');
        setTimeout(() => document.getElementById('login-password-input')?.focus(), 100);
      } else {
        setResetError(res.error || 'تعذر التحقق من كود إعادة التعيين.');
      }
    } catch (err) {
      setResetError(err?.message || 'حدث خطأ غير متوقع أثناء إعادة التعيين.');
    } finally {
      setResetBusy(false);
    }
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
                  onChange={(e) => { setUsername(e.target.value); setErrorMessage(''); }}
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
              {resetSuccessMsg && !errorMessage && (
                <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold bg-emerald-500/10 border border-emerald-500/30 px-3 py-2 rounded-xl">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{resetSuccessMsg}</span>
                </div>
              )}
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

            {/* Forgot Password Trigger */}
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => {
                  setResetError('');
                  setShowResetModal(true);
                }}
                className="inline-flex items-center gap-1.5 text-xs font-bold text-teal-400 hover:text-teal-300 transition-colors cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>نسيت كلمة المرور؟</span>
              </button>
            </div>

          </form>
        </div>
      </main>

      {/* Offline Developer-Signed Password Reset Modal */}
      {showResetModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-[#111A2B] border border-[#23324D] rounded-3xl p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#23324D]">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-teal-500/15 border border-teal-500/30 text-teal-400 flex items-center justify-center">
                  <KeyRound className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-sm font-extrabold text-white">إعادة تعيين كلمة المرور (أوفلاين)</h2>
                  <p className="text-[11px] text-slate-400">
                    {selectedUserObj ? `الحساب: ${selectedUserObj.full_name} (${selectedUserObj.username})` : 'حساب المالك / المدير العام'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowResetModal(false)}
                className="w-8 h-8 rounded-xl bg-[#17233A] hover:bg-[#23324D] text-slate-400 hover:text-white flex items-center justify-center cursor-pointer"
                aria-label="إغلاق"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {selectedUserObj && selectedUserObj.role !== 'admin' && !selectedUserObj.is_owner && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs leading-relaxed">
                💡 ملاحظة: لحسابات الموظفين، يمكن لمدير الصيدلية تغيير كلمة المرور مباشرة من <b>الإعدادات ← المستخدمين</b>. أو يمكنك استخدام كود الدعم الفني أدناه.
              </div>
            )}

            {/* Step 1: Machine ID to send via WhatsApp */}
            <div className="bg-[#0B1220] border border-[#23324D] rounded-2xl p-3.5 space-y-2">
              <div className="text-xs font-bold text-slate-300">① أرسل كود الجهاز للدعم الفني (واتساب):</div>
              <div className="flex items-center justify-between gap-2 bg-[#17233A] border border-[#23324D] rounded-xl px-3 py-2">
                <span className="font-mono text-xs font-extrabold text-teal-300 tracking-wider" dir="ltr">
                  {machineId}
                </span>
                <button
                  type="button"
                  onClick={handleCopyMachineId}
                  className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Copy className="w-3 h-3" />
                  <span>{copiedMachineId ? 'تم النسخ ✓' : 'نسخ'}</span>
                </button>
              </div>
            </div>

            {/* Step 2: Paste Developer Reset Code + New Password */}
            <form onSubmit={handleDeveloperPasswordReset} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-bold text-slate-300">
                  ② الصق كود إعادة التعيين المرسل من الدعم الفني:
                </label>
                <textarea
                  rows={3}
                  value={resetToken}
                  onChange={(e) => { setResetToken(e.target.value); setResetError(''); }}
                  placeholder="LIC2...."
                  dir="ltr"
                  className="w-full bg-[#0B1220] border border-[#23324D] focus:border-teal-400 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none resize-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="block text-xs font-bold text-slate-300">كلمة المرور الجديدة</label>
                  <input
                    type="password"
                    value={resetNewPass}
                    onChange={(e) => { setResetNewPass(e.target.value); setResetError(''); }}
                    placeholder="6 أحرف على الأقل..."
                    className="w-full bg-[#0B1220] border border-[#23324D] focus:border-teal-400 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-bold text-slate-300">تأكيد كلمة المرور</label>
                  <input
                    type="password"
                    value={resetConfirmPass}
                    onChange={(e) => { setResetConfirmPass(e.target.value); setResetError(''); }}
                    placeholder="أعد كتابة كلمة المرور..."
                    className="w-full bg-[#0B1220] border border-[#23324D] focus:border-teal-400 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none"
                  />
                </div>
              </div>

              {resetError && (
                <div className="flex items-center gap-2 text-rose-400 text-xs font-medium bg-rose-500/10 border border-rose-500/30 px-3 py-2 rounded-xl">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{resetError}</span>
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={resetBusy}
                  className="flex-1 py-2.5 rounded-xl bg-gradient-to-l from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 text-white text-xs font-black disabled:opacity-50 cursor-pointer"
                >
                  {resetBusy ? 'جاري التحقق والحفظ...' : 'تأكيد وإعادة تعيين كلمة المرور'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowResetModal(false)}
                  className="px-4 py-2.5 rounded-xl bg-[#17233A] hover:bg-[#23324D] text-slate-300 text-xs font-bold cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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
