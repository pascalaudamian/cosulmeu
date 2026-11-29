import React, { useState, useEffect } from 'react';
import {
  X,
  Upload,
  Globe,
  FileText,
  AlertTriangle,
  RefreshCw,
  CheckCircle2,
  FileUp
} from 'lucide-react';

interface AdminDirectUploadModalProps {
  open: boolean;
  initialMode?: 'upload' | 'url';
  initialRetailerId?: string;
  onClose: () => void;
  retailers: Array<{ id: string; name: string }>;
  fetchWithAuth: (url: string, options?: RequestInit) => Promise<Response>;
  onImported: (summary: {
    success: boolean;
    message: string;
    retailerId: string;
    totalExtracted?: number;
    publishedCount?: number;
  }) => void;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Fișierul selectat nu a putut fi citit.'));
    reader.readAsDataURL(file);
  });
}

export const AdminDirectUploadModal: React.FC<AdminDirectUploadModalProps> = ({
  open,
  initialMode = 'upload',
  initialRetailerId,
  onClose,
  retailers,
  fetchWithAuth,
  onImported
}) => {
  const [mode, setMode] = useState<'upload' | 'url'>(initialMode);
  const [retailerId, setRetailerId] = useState<string>(initialRetailerId || retailers[0]?.id || 'lidl');
  const [title, setTitle] = useState<string>('');
  const [uploadFormat, setUploadFormat] = useState<'auto' | 'pdf' | 'html' | 'api' | 'json' | 'csv' | 'xml' | 'xlsx' | 'image'>('auto');
  const [urlFormat, setUrlFormat] = useState<'auto' | 'html' | 'pdf' | 'api' | 'json' | 'csv' | 'xml'>('auto');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState<string>('');
  const [targetUrl, setTargetUrl] = useState<string>('');
  const [followLinks, setFollowLinks] = useState<boolean>(true);
  const [autoPublishValidated, setAutoPublishValidated] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    if (initialRetailerId) {
      setRetailerId(initialRetailerId);
    } else if (retailers[0]?.id && !retailers.some(r => r.id === retailerId)) {
      setRetailerId(retailers[0].id);
    }
    setErrorMessage(null);
  }, [open, initialMode, initialRetailerId, retailers]);

  if (!open) return null;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    setErrorMessage(null);
    if (file && file.size > 50 * 1024 * 1024) {
      setErrorMessage('Fișierul depășește limita maximă permisă de 50 MB.');
      setSelectedFile(null);
      return;
    }
    setSelectedFile(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    if (!retailerId) {
      setErrorMessage('Selectați retailerul asociat importului.');
      return;
    }

    if (mode === 'upload') {
      if (!selectedFile && !pastedText.trim()) {
        setErrorMessage('Încărcați un fișier (PDF, HTML, JSON, CSV, XML sau imagine) sau lipiți conținutul brut.');
        return;
      }

      setIsSubmitting(true);
      try {
        let contentBase64: string | undefined;
        let fileName = `${retailerId}-catalog.${uploadFormat === 'auto' ? 'txt' : uploadFormat}`;
        let mimeType: string | undefined;

        if (selectedFile) {
          contentBase64 = await readFileAsBase64(selectedFile);
          fileName = selectedFile.name;
          mimeType = selectedFile.type || undefined;
        }

        const res = await fetchWithAuth('/api/admin/catalog-importer/upload', {
          method: 'POST',
          body: JSON.stringify({
            retailerId,
            fileName,
            mimeType,
            contentBase64,
            contentText: !selectedFile ? pastedText : undefined,
            format: uploadFormat,
            title: title.trim() || undefined,
            autoPublishValidated
          })
        });

        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(json.error || json.message || 'Eroare la procesarea revistei încărcate.');
        }

        if (json.success === false) {
          setErrorMessage(json.error || json.message || 'Nu au fost identificate oferte valide în fișier.');
          return;
        }

        onImported({
          success: true,
          message: json.message || 'Revista a fost procesată și importată în Staging Queue.',
          retailerId,
          totalExtracted: json.totalExtracted,
          publishedCount: json.publishedCount
        });
        setSelectedFile(null);
        setPastedText('');
        setTitle('');
        onClose();
      } catch (err: any) {
        setErrorMessage(err?.message || 'Eroare la procesarea fișierului încărcat.');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Mode URL
    const trimmedUrl = targetUrl.trim();
    if (!trimmedUrl) {
      setErrorMessage('Introduceți adresa URL publică a paginii web sau catalogului.');
      return;
    }

    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Protocol invalid');
      }
    } catch {
      setErrorMessage('Adresa URL trebuie să înceapă cu http:// sau https://.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetchWithAuth('/api/admin/catalog-importer/import-url', {
        method: 'POST',
        body: JSON.stringify({
          retailerId,
          url: trimmedUrl,
          format: urlFormat,
          title: title.trim() || undefined,
          followLinks,
          autoPublishValidated
        })
      });

      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || json.message || 'Eroare la importul direct din URL.');
      }

      if (json.success === false) {
        setErrorMessage(json.error || json.message || 'Nu au putut fi extrase oferte de la adresa furnizată.');
        return;
      }

      onImported({
        success: true,
        message: json.message || 'Importul din pagină web / URL a fost finalizat.',
        retailerId,
        totalExtracted: json.totalExtracted,
        publishedCount: json.publishedCount
      });
      setTargetUrl('');
      setTitle('');
      onClose();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Eroare la importul din URL.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs">
      <div
        className="bg-white dark:bg-slate-900 rounded-3xl max-w-2xl w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[92vh]"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-800/60">
          <div>
            <h3 className="text-base font-extrabold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              {mode === 'upload' ? (
                <Upload className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Globe className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              )}
              <span>Import Direct: Revistă Retailer sau Pagină Web / URL</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Procesare nerestricționată în modurile PDF, HTML, API/JSON, CSV, XML sau imagini de catalog cu trimitere în Staging Queue.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Închide fereastra"
            className="p-1.5 rounded-xl hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="px-5 pt-4 flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setMode('upload');
              setErrorMessage(null);
            }}
            className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-colors cursor-pointer ${
              mode === 'upload'
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
            }`}
          >
            <FileUp className="w-3.5 h-3.5" />
            <span>Încarcă Revistă / Fișier Retailer</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('url');
              setErrorMessage(null);
            }}
            className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-colors cursor-pointer ${
              mode === 'url'
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Import Direct Pagină Web / URL</span>
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto flex-1 text-xs">
          {errorMessage && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-rose-800 dark:text-rose-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
              <div className="flex-1 font-semibold leading-relaxed">{errorMessage}</div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="direct-import-retailer" className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                Retailer Asociat *
              </label>
              <select
                id="direct-import-retailer"
                value={retailerId}
                onChange={e => setRetailerId(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-100 font-semibold text-xs focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
              >
                {retailers.map(r => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="direct-import-format" className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                Mod / Format Procesare
              </label>
              {mode === 'upload' ? (
                <select
                  id="direct-import-format"
                  value={uploadFormat}
                  onChange={e => setUploadFormat(e.target.value as any)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-100 font-semibold text-xs focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                >
                  <option value="auto">Detectare Automată (recomandat)</option>
                  <option value="pdf">PDF (Revistă digitală sau scanată OCR)</option>
                  <option value="html">HTML (Pagină web salvată)</option>
                  <option value="api">API / JSON (Feed structurat)</option>
                  <option value="json">JSON (Export produse)</option>
                  <option value="csv">CSV (Tabel de prețuri)</option>
                  <option value="xml">XML (Feed cataloage)</option>
                  <option value="image">Imagine pagină revistă (PNG/JPG/WEBP)</option>
                </select>
              ) : (
                <select
                  id="direct-import-format"
                  value={urlFormat}
                  onChange={e => setUrlFormat(e.target.value as any)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-100 font-semibold text-xs focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                >
                  <option value="auto">Detectare Automată (HTML / PDF / JSON)</option>
                  <option value="html">HTML (Pagină web retailer)</option>
                  <option value="pdf">PDF (Link direct revistă PDF)</option>
                  <option value="api">API (Endpoint JSON)</option>
                  <option value="json">JSON (Feed produse)</option>
                  <option value="csv">CSV (Feed tabelar)</option>
                  <option value="xml">XML (Feed XML)</option>
                </select>
              )}
            </div>
          </div>

          <div>
            <label htmlFor="direct-import-title" className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
              Titlu Document / Campanie (opțional)
            </label>
            <input
              id="direct-import-title"
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="Ex: Revistă Săptămânală Oferte Mai 2026"
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-medium text-xs focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
            />
          </div>

          {mode === 'upload' ? (
            <>
              <div>
                <label htmlFor="direct-import-file" className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Fișier Revistă sau Export Retailer (max 50 MB)
                </label>
                <label
                  htmlFor="direct-import-file"
                  className="flex flex-col items-center justify-center gap-1.5 p-4 rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-emerald-400 dark:hover:border-emerald-500 bg-slate-50/70 dark:bg-slate-950/60 cursor-pointer transition-colors text-center"
                >
                  <FileText className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />
                  <span className="font-bold text-slate-800 dark:text-slate-200">
                    {selectedFile ? selectedFile.name : 'Click pentru a selecta fișierul (.pdf, .html, .json, .csv, .xml, .png, .jpg)'}
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {selectedFile
                      ? `${(selectedFile.size / 1024).toFixed(1)} KB • ${selectedFile.type || 'format detectat automat'}`
                      : 'PDF-urile scanate și imaginile de revistă folosesc automat recunoașterea multimodală când sunt disponibile.'}
                  </span>
                  <input
                    id="direct-import-file"
                    type="file"
                    accept=".pdf,.html,.htm,.json,.csv,.xml,.xlsx,.png,.jpg,.jpeg,.webp,.avif"
                    onChange={handleFileChange}
                    className="sr-only"
                  />
                </label>
              </div>

              <div>
                <label htmlFor="direct-import-raw-text" className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Sau lipește conținut HTML / JSON API / CSV / XML direct
                </label>
                <textarea
                  id="direct-import-raw-text"
                  rows={4}
                  value={pastedText}
                  onChange={e => setPastedText(e.target.value)}
                  disabled={Boolean(selectedFile)}
                  placeholder={selectedFile ? 'Fișier selectat mai sus (golește selecția fișierului pentru a lipi text).' : 'Lipește codul sursă HTML al paginii de oferte, JSON-ul de la API sau CSV/XML...'}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-mono text-[11px] outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 disabled:opacity-50"
                />
              </div>
            </>
          ) : (
            <>
              <div>
                <label htmlFor="direct-import-url" className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  URL Pagină Web Retailer, Revistă PDF sau Endpoint API *
                </label>
                <div className="relative">
                  <Globe className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-2.5" />
                  <input
                    id="direct-import-url"
                    type="url"
                    value={targetUrl}
                    onChange={e => setTargetUrl(e.target.value)}
                    placeholder="https://www.retailer.ro/oferte-saptamanale"
                    className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-mono text-xs outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                    required
                  />
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                  Acceptă orice domeniu public HTTP/HTTPS (protecția SSRF blochează automat adresele locale sau private).
                </p>
              </div>

              <label className="flex items-center gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/60 cursor-pointer">
                <input
                  type="checkbox"
                  checked={followLinks}
                  onChange={e => setFollowLinks(e.target.checked)}
                  className="w-4 h-4 text-emerald-600 rounded-md border-slate-300 dark:border-slate-600 focus:ring-emerald-500"
                />
                <span className="font-semibold text-slate-700 dark:text-slate-200">
                  Explorează automat și subpaginile de promoții / link-urile PDF găsite pe pagină
                </span>
              </label>
            </>
          )}

          <label className="flex items-center gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/60 cursor-pointer">
            <input
              type="checkbox"
              checked={autoPublishValidated}
              onChange={e => setAutoPublishValidated(e.target.checked)}
              className="w-4 h-4 text-emerald-600 rounded-md border-slate-300 dark:border-slate-600 focus:ring-emerald-500"
            />
            <span className="font-semibold text-slate-700 dark:text-slate-200">
              Publică automat în catalog ofertele validate cu potrivire exactă (restul rămân în Staging Queue)
            </span>
          </label>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
            >
              Anulează
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Se procesează...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{mode === 'upload' ? 'Procesează & Trimite în Staging' : 'Descarcă & Extrage Oferte'}</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
