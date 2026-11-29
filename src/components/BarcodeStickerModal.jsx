import React from 'react';
import { X, Printer, Barcode } from 'lucide-react';
import { getPharmacyName } from '../utils/pharmacyIdentity';
import { encodeCode128B } from '../utils/code128';

export function BarcodeStickerModal({ isOpen, onClose, medicine, pharmacyName = getPharmacyName() }) {
  if (!isOpen || !medicine) return null;

  const barcodeText = String(medicine.barcode || '').trim();
  const encoded = encodeCode128B(barcodeText);

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 select-none print:static print:bg-white print:p-0">
      <div className="w-full max-w-sm bg-[#111A2B] border border-[#23324D] rounded-3xl shadow-card-dark overflow-hidden flex flex-col animate-in fade-in zoom-in-95 duration-200 print:border-0 print:shadow-none print:bg-white print:max-w-none print:rounded-none">
        
        {/* Header */}
        <div className="p-4 border-b border-[#23324D] flex items-center justify-between bg-[#17233A]/80 print:hidden">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-teal-500/20 border border-teal-500/40 flex items-center justify-center text-teal-400">
              <Barcode className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-white text-sm">استيكر الباركود اللاصق</h3>
              <p className="text-[10px] text-slate-400">مقاس قياسي 38x25mm لطابعات الباركود (Code 128)</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-xl bg-[#17233A] hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 border border-[#23324D] flex items-center justify-center transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Sticker Preview Box */}
        <div className="p-6 bg-slate-900/60 flex flex-col items-center justify-center print:p-0 print:bg-white">
          <div data-print-area="true" className="no-invert w-64 bg-white text-slate-950 p-3 rounded-xl shadow-lg border border-slate-300 text-center font-mono print:border-0 print:shadow-none print:rounded-none">
            {/* Pharmacy Name */}
            <div className="text-[10px] font-bold text-slate-700 tracking-tight mb-1 truncate">
              {pharmacyName}
            </div>

            {/* Medicine Name */}
            <div className="font-black text-xs text-slate-900 leading-tight truncate">
              {medicine.trade_name_ar || medicine.trade_name}
            </div>
            <div className="text-[9px] text-slate-500 truncate mb-1">
              {medicine.trade_name}
            </div>

            {/* Real Scannable ISO/IEC 15417 Code 128B Barcode */}
            <div className="py-1 my-1 border-y border-dashed border-slate-200 flex flex-col items-center">
              {encoded.bars.length > 0 ? (
                <svg
                  className="w-full h-11"
                  viewBox={`0 0 ${encoded.totalModules} 44`}
                  preserveAspectRatio="none"
                  role="img"
                  aria-label={`Barcode ${encoded.normalizedText}`}
                >
                  <rect x="0" y="0" width={encoded.totalModules} height="44" fill="#ffffff" />
                  {encoded.bars.map((bar, idx) => (
                    <rect key={idx} x={bar.x} y="2" width={bar.w} height="40" fill="#000000" />
                  ))}
                </svg>
              ) : (
                <div className="text-[10px] text-rose-600 py-3 font-sans">لا يوجد باركود صالح لهذا الصنف</div>
              )}
              <div className="text-[10px] font-bold tracking-widest text-slate-800 mt-0.5" dir="ltr">
                {barcodeText || '---'}
              </div>
            </div>

            {/* Price & Shelf */}
            <div className="flex justify-between items-center text-[10px] font-black pt-1">
              <span className="text-slate-600 font-sans">الرف: {medicine.shelf || '-'}</span>
              <span className="text-emerald-700 font-sans font-bold text-xs" dir="ltr">
                {(Number(medicine.price_box) || 0).toFixed(2)} EGP
              </span>
            </div>
          </div>
        </div>

        {/* Modal Actions */}
        <div className="p-4 border-t border-[#23324D] bg-[#111A2B] flex items-center justify-between gap-3 print:hidden">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2 rounded-xl bg-[#17233A] hover:bg-[#202E4C] text-white text-xs font-semibold border border-[#23324D]"
          >
            إلغاء
          </button>
          <button
            type="button"
            onClick={handlePrint}
            className="flex-1 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 shadow-glow-teal transition-all active:scale-95"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>طباعة الاستيكر</span>
          </button>
        </div>

      </div>
    </div>
  );
}
