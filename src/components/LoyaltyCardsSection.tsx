import React, { useState, useEffect, useMemo } from 'react';
import {
  CreditCard,
  Plus,
  ScanBarcode,
  Copy,
  Check,
  Pencil,
  Trash2,
  X,
  Maximize2,
  Minimize2,
  AlertTriangle,
  CheckCircle2,
  Search,
  Sun
} from 'lucide-react';
import type { LoyaltyBarcodeFormat, LoyaltyCard } from '../types.js';
import {
  MAJOR_LOYALTY_SUPERMARKETS,
  validateBarcodeInput,
  detectSuggestedBarcodeFormat,
  type LoyaltySupermarketPreset
} from '../utils/barcodeGenerator.js';
import { BarcodeSvg } from './BarcodeSvg.js';

interface LoyaltyCardsSectionProps {
  cards: LoyaltyCard[];
  isAuthenticated: boolean;
  accessToken?: string;
  onSaveCards: (nextCards: LoyaltyCard[]) => void | Promise<void>;
}

const FORMAT_LABELS: Record<LoyaltyBarcodeFormat, string> = {
  EAN13: 'EAN-13',
  EAN8: 'EAN-8',
  CODE128: 'Code 128',
  ITF: 'ITF (2 din 5)'
};

function getPresetMeta(retailerId: string): LoyaltySupermarketPreset | undefined {
  return MAJOR_LOYALTY_SUPERMARKETS.find(p => p.retailerId === retailerId.toLowerCase());
}

export const LoyaltyCardsSection: React.FC<LoyaltyCardsSectionProps> = ({
  cards,
  isAuthenticated,
  accessToken,
  onSaveCards
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);

  // Form state
  const [selectedRetailerId, setSelectedRetailerId] = useState<string>('lidl');
  const [customRetailerName, setCustomRetailerName] = useState<string>('');
  const [cardName, setCardName] = useState<string>('Lidl Plus');
  const [barcodeInput, setBarcodeInput] = useState<string>('');
  const [formatMode, setFormatMode] = useState<LoyaltyBarcodeFormat | 'AUTO'>('AUTO');
  const [notes, setNotes] = useState<string>('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Checkout scan modal state
  const [activeScanCardId, setActiveScanCardId] = useState<string | null>(null);
  const [wideScanMode, setWideScanMode] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const activeScanCard = useMemo(
    () => cards.find(c => c.id === activeScanCardId) || null,
    [cards, activeScanCardId]
  );

  // Keep screen awake while displaying barcode at checkout
  useEffect(() => {
    if (!activeScanCard) return;
    let wakeLockSentinel: { release: () => Promise<void> } | null = null;
    let cancelled = false;

    const requestWakeLock = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
        };
        if (nav?.wakeLock?.request) {
          const sentinel = await nav.wakeLock.request('screen');
          if (cancelled) {
            await sentinel.release().catch(() => {});
          } else {
            wakeLockSentinel = sentinel;
          }
        }
      } catch {
        // WakeLock optional — ignore if unsupported or battery saver blocks it
      }
    };

    void requestWakeLock();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActiveScanCardId(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', handleKeyDown);
      if (wakeLockSentinel) {
        void wakeLockSentinel.release().catch(() => {});
      }
    };
  }, [activeScanCard]);

  // Escape closes form modal
  useEffect(() => {
    if (!isFormOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsFormOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isFormOpen]);

  const filteredCards = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return cards;
    return cards.filter(
      c =>
        c.retailerName.toLowerCase().includes(q) ||
        c.cardName.toLowerCase().includes(q) ||
        c.barcodeValue.toLowerCase().includes(q)
    );
  }, [cards, searchQuery]);

  const savedRetailerIds = useMemo(
    () => new Set(cards.map(c => c.retailerId.toLowerCase())),
    [cards]
  );

  const liveValidation = useMemo(
    () => validateBarcodeInput(barcodeInput, formatMode),
    [barcodeInput, formatMode]
  );

  const openAddModal = (preset?: LoyaltySupermarketPreset) => {
    setEditingCardId(null);
    setFormError(null);
    if (preset) {
      setSelectedRetailerId(preset.retailerId);
      setCustomRetailerName(preset.retailerName);
      setCardName(preset.defaultCardName);
      setFormatMode('AUTO');
    } else {
      setSelectedRetailerId('lidl');
      setCustomRetailerName('Lidl');
      setCardName('Lidl Plus');
      setFormatMode('AUTO');
    }
    setBarcodeInput('');
    setNotes('');
    setIsFormOpen(true);
  };

  const openEditModal = (card: LoyaltyCard) => {
    setEditingCardId(card.id);
    setFormError(null);
    const preset = getPresetMeta(card.retailerId);
    setSelectedRetailerId(preset ? preset.retailerId : 'other');
    setCustomRetailerName(card.retailerName);
    setCardName(card.cardName);
    setBarcodeInput(card.barcodeValue);
    setFormatMode(card.barcodeFormat);
    setNotes(card.notes || '');
    setIsFormOpen(true);
  };

  const handleSelectPresetInForm = (retailerId: string) => {
    setSelectedRetailerId(retailerId);
    if (retailerId === 'other') {
      if (!editingCardId) {
        setCustomRetailerName('');
        setCardName('Card fidelitate');
      }
      return;
    }
    const preset = getPresetMeta(retailerId);
    if (preset) {
      setCustomRetailerName(preset.retailerName);
      if (!editingCardId) {
        setCardName(preset.defaultCardName);
      }
    }
  };

  const handleCopyCode = async (card: LoyaltyCard) => {
    try {
      await navigator.clipboard.writeText(card.barcodeValue);
      setCopiedId(card.id);
      setTimeout(() => setCopiedId(prev => (prev === card.id ? null : prev)), 2000);
    } catch {
      setFeedback({ type: 'err', text: 'Nu am putut copia codul în clipboard.' });
    }
  };

  const handleSubmitCard = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFeedback(null);

    const preset = getPresetMeta(selectedRetailerId);
    const retailerId = selectedRetailerId === 'other' ? 'other' : selectedRetailerId;
    const retailerName =
      selectedRetailerId === 'other'
        ? customRetailerName.trim()
        : preset?.retailerName || customRetailerName.trim();

    if (!retailerName) {
      setFormError('Introdu numele supermarketului.');
      return;
    }
    if (!cardName.trim()) {
      setFormError('Introdu numele cardului de fidelitate.');
      return;
    }

    const check = validateBarcodeInput(barcodeInput, formatMode);
    if (!check.valid) {
      setFormError(check.error || 'Cod de bare invalid.');
      return;
    }

    setIsSaving(true);
    try {
      const now = new Date().toISOString();
      const cardId =
        editingCardId ||
        (typeof crypto !== 'undefined' && crypto.randomUUID
          ? `lc-${crypto.randomUUID()}`
          : `lc-${Date.now()}`);

      const payload = {
        id: cardId,
        retailerId,
        retailerName,
        cardName: cardName.trim(),
        barcodeValue: check.normalizedValue,
        barcodeFormat: check.resolvedFormat,
        notes: notes.trim() || undefined
      };

      if (isAuthenticated && accessToken) {
        const res = await fetch('/api/user/loyalty-cards', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || 'Nu am putut salva cardul pe server.');
        }
        await onSaveCards(data.cards);
      } else {
        const existing = cards.find(c => c.id === cardId);
        const nextCard: LoyaltyCard = {
          ...payload,
          createdAt: existing?.createdAt || now,
          updatedAt: now
        };
        const nextCards = existing
          ? cards.map(c => (c.id === cardId ? nextCard : c))
          : [nextCard, ...cards];
        await onSaveCards(nextCards);
      }

      setIsFormOpen(false);
      setFeedback({
        type: 'ok',
        text: editingCardId
          ? `Cardul „${payload.cardName}” a fost actualizat.`
          : `Cardul „${payload.cardName}” a fost salvat și este gata de scanat la casă.`
      });
      setTimeout(() => setFeedback(null), 3500);
    } catch (err: any) {
      setFormError(err?.message || 'Eroare la salvarea cardului de fidelitate.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteCard = async (cardId: string) => {
    setFeedback(null);
    try {
      if (isAuthenticated && accessToken) {
        const res = await fetch(`/api/user/loyalty-cards/${encodeURIComponent(cardId)}`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${accessToken}`
          }
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || 'Nu am putut șterge cardul.');
        }
        await onSaveCards(data.cards);
      } else {
        await onSaveCards(cards.filter(c => c.id !== cardId));
      }
      setConfirmDeleteId(null);
      if (activeScanCardId === cardId) setActiveScanCardId(null);
      setFeedback({ type: 'ok', text: 'Cardul a fost eliminat din portofel.' });
      setTimeout(() => setFeedback(null), 3000);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Eroare la ștergerea cardului.' });
    }
  };

  const suggestedAutoFormat = useMemo(
    () => (barcodeInput.trim() ? detectSuggestedBarcodeFormat(barcodeInput) : null),
    [barcodeInput]
  );

  return (
    <div className="space-y-6">
      {/* Header & Primary Action */}
      <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/90 dark:border-slate-800 p-5 sm:p-7 shadow-xs space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-100 dark:border-slate-800">
          <div>
            <div className="flex items-center gap-2">
              <CreditCard className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <h3 className="font-bold text-base sm:text-lg text-slate-900 dark:text-slate-100">
                Carduri de Fidelitate
              </h3>
            </div>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-1">
              Păstrează codurile de bare ale cardurilor tale de supermarket într-un singur loc pentru scanare rapidă la casa de marcat.
            </p>
            <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2 tabular-nums">
              <span>{cards.length} {cards.length === 1 ? 'card salvat' : 'carduri salvate'}</span>
              <span aria-hidden="true">·</span>
              <span>{isAuthenticated ? 'Sincronizat în cont + cache offline' : 'Salvat local pe dispozitiv'}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => openAddModal()}
            className="min-h-[44px] px-5 py-2.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm shadow-sm transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4 shrink-0" />
            <span>Adaugă card</span>
          </button>
        </div>

        {/* Feedback */}
        {feedback && (
          <div
            className={`p-3.5 rounded-2xl border text-xs sm:text-sm font-semibold flex items-center gap-2 ${
              feedback.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                : 'bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
            }`}
          >
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        {/* Quick-Add Major Supermarkets Strip */}
        <div>
          <div className="text-xs font-semibold text-slate-600 dark:text-slate-400 mb-2.5">
            Adăugare rapidă pentru supermarketurile principale
          </div>
          <div className="flex flex-wrap gap-2">
            {MAJOR_LOYALTY_SUPERMARKETS.map(preset => {
              const hasCard = savedRetailerIds.has(preset.retailerId);
              return (
                <button
                  key={preset.retailerId}
                  type="button"
                  onClick={() => openAddModal(preset)}
                  className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-bold inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    hasCard
                      ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50/50 dark:bg-emerald-950/30 text-slate-800 dark:text-slate-200 hover:bg-emerald-50 dark:hover:bg-emerald-950/50'
                      : 'border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/50 text-slate-800 dark:text-slate-200 hover:border-emerald-400 dark:hover:border-emerald-600 hover:bg-white dark:hover:bg-slate-800'
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-md text-white text-[10px] font-black flex items-center justify-center shrink-0 ${preset.brandColor}`}
                  >
                    {preset.retailerName.charAt(0)}
                  </span>
                  <span>{preset.retailerName}</span>
                  {hasCard ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <Plus className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Search bar when user has multiple cards */}
        {cards.length > 2 && (
          <div className="relative max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Caută după supermarket, nume card sau cod..."
              aria-label="Caută card de fidelitate"
              className="w-full min-h-[44px] pl-10 pr-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 outline-none"
            />
          </div>
        )}
      </div>

      {/* Cards Grid or Empty State */}
      {filteredCards.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/90 dark:border-slate-800 p-8 sm:p-10 text-center space-y-3 shadow-xs">
          <div className="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center mx-auto">
            <ScanBarcode className="w-6 h-6" />
          </div>
          <h4 className="font-bold text-base text-slate-900 dark:text-slate-100">
            {cards.length === 0
              ? 'Nu ai adăugat încă niciun card de fidelitate'
              : 'Niciun card nu corespunde căutării'}
          </h4>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
            {cards.length === 0
              ? 'Selectează unul dintre supermarketurile de mai sus sau apasă „Adaugă card” pentru a stoca codul de bare. La casa de marcat deschizi cardul pe ecran cu contrast maxim.'
              : 'Încearcă un alt termen de căutare sau resetează filtrul.'}
          </p>
          {cards.length === 0 && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => openAddModal()}
                className="min-h-[44px] px-5 py-2.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm transition-colors inline-flex items-center gap-2 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Adaugă primul card</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredCards.map(card => {
            const preset = getPresetMeta(card.retailerId);
            const brandColor = preset?.brandColor || 'bg-slate-700';
            const isConfirmingDelete = confirmDeleteId === card.id;

            return (
              <div
                key={card.id}
                className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/90 dark:border-slate-800 p-5 shadow-xs flex flex-col justify-between gap-4"
              >
                {/* Top Card Header */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl text-white font-black text-sm flex items-center justify-center shrink-0 ${brandColor}`}
                    >
                      {card.retailerName.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-bold text-sm sm:text-base text-slate-900 dark:text-slate-100 truncate">
                        {card.cardName}
                      </h4>
                      <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 truncate">
                        <span>{card.retailerName}</span>
                        <span aria-hidden="true">·</span>
                        <span>{FORMAT_LABELS[card.barcodeFormat]}</span>
                      </div>
                    </div>
                  </div>

                  {/* Quick Edit / Delete controls */}
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => openEditModal(card)}
                      aria-label={`Editează ${card.cardName}`}
                      className="min-h-[44px] min-w-[44px] rounded-xl text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    {!isConfirmingDelete ? (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(card.id)}
                        aria-label={`Șterge ${card.cardName}`}
                        className="min-h-[44px] min-w-[44px] rounded-xl text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center justify-center transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    ) : (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDeleteCard(card.id)}
                          className="min-h-[44px] px-3 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
                        >
                          Șterge
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="min-h-[44px] px-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                        >
                          Nu
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* High-contrast white scannable barcode surface */}
                <button
                  type="button"
                  onClick={() => {
                    setWideScanMode(false);
                    setActiveScanCardId(card.id);
                  }}
                  className="w-full text-left group cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-2xl"
                  title="Deschide modul de scanare la casa de marcat"
                >
                  <BarcodeSvg
                    value={card.barcodeValue}
                    format={card.barcodeFormat}
                    height={66}
                    showText={true}
                    className="group-hover:border-emerald-400 transition-colors"
                  />
                </button>

                {card.notes && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {card.notes}
                  </p>
                )}

                {/* Primary & Secondary Actions */}
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setWideScanMode(false);
                      setActiveScanCardId(card.id);
                    }}
                    className="flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-900 dark:bg-emerald-600 hover:bg-slate-800 dark:hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <ScanBarcode className="w-4 h-4 shrink-0" />
                    <span>Scanează la casă</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleCopyCode(card)}
                    aria-label={`Copiază codul pentru ${card.cardName}`}
                    className="min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                  >
                    {copiedId === card.id ? (
                      <>
                        <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                        <span>Copiat</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4" />
                        <span>Copiază</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* =========================================================================
          MODAL 1: ADD / EDIT LOYALTY CARD
         ========================================================================= */}
      {isFormOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="loyalty-form-title"
          className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <div className="bg-white dark:bg-slate-900 w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xl max-h-[92vh] overflow-y-auto p-5 sm:p-6 space-y-5">
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <CreditCard className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                <h4 id="loyalty-form-title" className="font-bold text-base text-slate-900 dark:text-slate-100">
                  {editingCardId ? 'Editează card de fidelitate' : 'Adaugă card de fidelitate'}
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setIsFormOpen(false)}
                aria-label="Închide fereastra"
                className="min-h-[44px] min-w-[44px] rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitCard} className="space-y-4">
              <div>
                <label
                  htmlFor="loyalty-retailer-select"
                  className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5"
                >
                  Supermarket
                </label>
                <select
                  id="loyalty-retailer-select"
                  value={selectedRetailerId}
                  onChange={e => handleSelectPresetInForm(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100 focus:border-emerald-500 outline-none"
                >
                  {MAJOR_LOYALTY_SUPERMARKETS.map(p => (
                    <option key={p.retailerId} value={p.retailerId}>
                      {p.retailerName} ({p.defaultCardName})
                    </option>
                  ))}
                  <option value="other">Alt supermarket / magazin</option>
                </select>
              </div>

              {selectedRetailerId === 'other' && (
                <div>
                  <label
                    htmlFor="loyalty-custom-retailer"
                    className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5"
                  >
                    Numele magazinului
                  </label>
                  <input
                    id="loyalty-custom-retailer"
                    type="text"
                    required
                    maxLength={80}
                    placeholder="Ex: Cora, LaDoiPași, DM"
                    value={customRetailerName}
                    onChange={e => setCustomRetailerName(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100 focus:border-emerald-500 outline-none"
                  />
                </div>
              )}

              <div>
                <label
                  htmlFor="loyalty-card-name"
                  className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5"
                >
                  Denumirea cardului
                </label>
                <input
                  id="loyalty-card-name"
                  type="text"
                  required
                  maxLength={80}
                  placeholder="Ex: Lidl Plus, Kaufland Card"
                  value={cardName}
                  onChange={e => setCardName(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100 focus:border-emerald-500 outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label
                    htmlFor="loyalty-barcode-value"
                    className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5"
                  >
                    Număr / Cod de bare
                  </label>
                  <input
                    id="loyalty-barcode-value"
                    type="text"
                    required
                    maxLength={64}
                    placeholder="Ex: 2400001234567"
                    value={barcodeInput}
                    onChange={e => setBarcodeInput(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 focus:border-emerald-500 outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="loyalty-barcode-format"
                    className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5"
                  >
                    Format cod
                  </label>
                  <select
                    id="loyalty-barcode-format"
                    value={formatMode}
                    onChange={e => setFormatMode(e.target.value as LoyaltyBarcodeFormat | 'AUTO')}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100 focus:border-emerald-500 outline-none"
                  >
                    <option value="AUTO">
                      Auto {suggestedAutoFormat ? `(${FORMAT_LABELS[suggestedAutoFormat]})` : ''}
                    </option>
                    <option value="EAN13">EAN-13</option>
                    <option value="EAN8">EAN-8</option>
                    <option value="CODE128">Code 128</option>
                    <option value="ITF">ITF (2 din 5)</option>
                  </select>
                </div>
              </div>

              {getPresetMeta(selectedRetailerId)?.hint && (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {getPresetMeta(selectedRetailerId)?.hint}
                </p>
              )}

              {/* Live Scannable Preview */}
              {barcodeInput.trim().length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                    Previzualizare cod de bare ({FORMAT_LABELS[liveValidation.resolvedFormat]})
                  </div>
                  <BarcodeSvg
                    value={barcodeInput}
                    format={formatMode}
                    height={68}
                    showText={true}
                  />
                </div>
              )}

              <div>
                <label
                  htmlFor="loyalty-card-notes"
                  className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5"
                >
                  Notă scurtă (opțional)
                </label>
                <input
                  id="loyalty-card-notes"
                  type="text"
                  maxLength={120}
                  placeholder="Ex: Card familie / Cont secundar"
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-900 dark:text-slate-100 focus:border-emerald-500 outline-none"
                />
              </div>

              {formError && (
                <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300 font-semibold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setIsFormOpen(false)}
                  className="min-h-[44px] px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Anulează
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold shadow-sm transition-colors disabled:opacity-60 cursor-pointer"
                >
                  {isSaving ? 'Se salvează…' : editingCardId ? 'Salvează modificările' : 'Salvează cardul'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =========================================================================
          MODAL 2: HIGH-CONTRAST CHECKOUT SCAN MODE ("MOD SCANARE LA CASĂ")
         ========================================================================= */}
      {activeScanCard && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="checkout-scan-title"
          className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6"
        >
          <div className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xl p-5 sm:p-7 space-y-5">
            {/* Top Bar */}
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className={`w-10 h-10 rounded-xl text-white font-black text-sm flex items-center justify-center shrink-0 ${
                    getPresetMeta(activeScanCard.retailerId)?.brandColor || 'bg-slate-700'
                  }`}
                >
                  {activeScanCard.retailerName.charAt(0).toUpperCase()}
                </div>
                <div className="min-w-0">
                  <h4
                    id="checkout-scan-title"
                    className="font-black text-base sm:text-lg text-slate-900 dark:text-slate-100 truncate"
                  >
                    {activeScanCard.cardName}
                  </h4>
                  <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                    <span>{activeScanCard.retailerName}</span>
                    <span aria-hidden="true">·</span>
                    <span>{FORMAT_LABELS[activeScanCard.barcodeFormat]}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setWideScanMode(prev => !prev)}
                  aria-label={wideScanMode ? 'Dimensiune normală' : 'Mărește codul de bare'}
                  className="min-h-[44px] min-w-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {wideScanMode ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                  <span className="hidden sm:inline">{wideScanMode ? 'Normal' : 'Mărește'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveScanCardId(null)}
                  aria-label="Închide modul de scanare"
                  className="min-h-[44px] min-w-[44px] rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Bright White High-Contrast Barcode Presentation */}
            <div className="rounded-3xl bg-white p-4 sm:p-6 border-2 border-slate-200 shadow-inner">
              <BarcodeSvg
                value={activeScanCard.barcodeValue}
                format={activeScanCard.barcodeFormat}
                height={wideScanMode ? 150 : 112}
                showText={true}
                largeText={true}
                className="border-0 shadow-none p-0"
              />
            </div>

            {/* Helpful Checkout Tip & Actions */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
              <div className="flex items-center gap-2">
                <Sun className="w-4 h-4 text-amber-500 shrink-0" />
                <span>Apropie ecranul de cititorul casei de marcat. Mărește luminozitatea telefonului dacă este nevoie.</span>
              </div>

              <button
                type="button"
                onClick={() => void handleCopyCode(activeScanCard)}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs inline-flex items-center justify-center gap-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 shrink-0 cursor-pointer"
              >
                {copiedId === activeScanCard.id ? (
                  <>
                    <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    <span>Cod copiat</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-4 h-4" />
                    <span>Copiază codul</span>
                  </>
                )}
              </button>
            </div>

            {/* Quick Card Switcher when user has multiple cards */}
            {cards.length > 1 && (
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-2">
                  Schimbă rapid cardul
                </div>
                <div className="flex items-center gap-2 overflow-x-auto pb-1">
                  {cards.map(c => {
                    const isCurrent = c.id === activeScanCard.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setActiveScanCardId(c.id)}
                        className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 border transition-colors cursor-pointer ${
                          isCurrent
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
                        }`}
                      >
                        {c.retailerName}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
