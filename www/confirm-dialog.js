/* confirm-dialog.js — the shared in-app confirmation dialog (showConfirmDialog).
 * Moved out of mates.js on 2026-12-11 when realmates was removed; unchanged. */
// ── Shared in-app confirmation dialog (replaces browser confirm()) ──
// Used by follows.js (Unfollow) and notifications.js (follow requests). Builds
// itself lazily on first use, so no extra markup is needed in any HTML file.
// window.confirm() is suppressed in the iOS WebView, so never fall back to it.
function _ensureConfirmDialogEl() {
    let overlay = document.getElementById('rmConfirmOverlay');
    if (overlay) return overlay;

    const style = document.createElement('style');
    style.textContent = `
        #rmConfirmOverlay {
            position: fixed; inset: 0; background: rgba(15,23,42,0.55);
            z-index: 999998; display: none; align-items: center; justify-content: center;
            padding: 20px; opacity: 0; transition: opacity 0.2s ease;
        }
        #rmConfirmOverlay.open { display: flex; }
        #rmConfirmOverlay.show { opacity: 1; }
        #rmConfirmBox {
            background: #fff; border-radius: 20px; width: 100%; max-width: 360px;
            padding: 24px; box-shadow: 0 20px 60px rgba(0,0,0,0.25);
            font-family: 'Inter', sans-serif;
            transform: scale(0.92) translateY(8px); opacity: 0;
            transition: transform 0.2s ease, opacity 0.2s ease;
        }
        #rmConfirmOverlay.show #rmConfirmBox { transform: scale(1) translateY(0); opacity: 1; }
        #rmConfirmTitle { font-size: 17px; font-weight: 800; color: #0f172a; margin: 0 0 8px; }
        #rmConfirmMsg { font-size: 13.5px; color: #64748b; line-height: 1.5; margin: 0 0 22px; }
        #rmConfirmActions { display: flex; gap: 10px; }
        .rm-confirm-btn {
            flex: 1; padding: 11px; border-radius: 12px; border: none;
            font-size: 13.5px; font-weight: 700; cursor: pointer; font-family: inherit;
            transition: all 0.15s;
        }
        #rmConfirmCancel { background: #f1f5f9; color: #334155; }
        #rmConfirmCancel:hover { background: #e2e8f0; }
        #rmConfirmOk { background: #ef4444; color: #fff; }
        #rmConfirmOk:hover { background: #dc2626; }
        html[data-theme="dark"] #rmConfirmBox { background: #1e293b; }
        html[data-theme="dark"] #rmConfirmTitle { color: #f1f5f9; }
        html[data-theme="dark"] #rmConfirmMsg { color: #94a3b8; }
        html[data-theme="dark"] #rmConfirmCancel { background: #334155; color: #f1f5f9; }
        html[data-theme="dark"] #rmConfirmCancel:hover { background: #475569; }
        @media (max-width: 480px) {
            #rmConfirmOverlay { align-items: flex-end; }
            #rmConfirmBox { max-width: 100%; border-radius: 24px 24px 0 0; }
        }
    `;
    document.head.appendChild(style);

    overlay = document.createElement('div');
    overlay.id = 'rmConfirmOverlay';
    overlay.innerHTML = `
        <div id="rmConfirmBox">
            <h3 id="rmConfirmTitle"></h3>
            <p id="rmConfirmMsg"></p>
            <div id="rmConfirmActions">
                <button type="button" id="rmConfirmCancel" class="rm-confirm-btn">Cancel</button>
                <button type="button" id="rmConfirmOk" class="rm-confirm-btn">Confirm</button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    return overlay;
}

// Returns a Promise<boolean> — resolves true if the user confirmed.
function showConfirmDialog({ title, message, confirmText = 'Confirm', cancelText = 'Cancel' } = {}) {
    return new Promise(resolve => {
        const overlay = _ensureConfirmDialogEl();
        overlay.querySelector('#rmConfirmTitle').textContent = title || 'Are you sure?';
        overlay.querySelector('#rmConfirmMsg').textContent = message || '';
        const okBtn = overlay.querySelector('#rmConfirmOk');
        const cancelBtn = overlay.querySelector('#rmConfirmCancel');
        okBtn.textContent = confirmText;
        cancelBtn.textContent = cancelText;

        const close = (result) => {
            overlay.classList.remove('show');
            setTimeout(() => overlay.classList.remove('open'), 200);
            okBtn.removeEventListener('click', onOk);
            cancelBtn.removeEventListener('click', onCancel);
            overlay.removeEventListener('click', onOverlay);
            document.removeEventListener('keydown', onKey);
            resolve(result);
        };
        const onOk = () => close(true);
        const onCancel = () => close(false);
        const onOverlay = (e) => { if (e.target === overlay) close(false); };
        const onKey = (e) => { if (e.key === 'Escape') close(false); };

        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
        overlay.addEventListener('click', onOverlay);
        document.addEventListener('keydown', onKey);

        overlay.classList.add('open');
        requestAnimationFrame(() => overlay.classList.add('show'));
    });
}
