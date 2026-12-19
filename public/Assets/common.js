// --- Global Image & PFP Auto-Fallback ---
window.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.src) return;

    // 1. If a user/contributor avatar fails to load, fallback to /Assets/placeholder_pfp.webp
    const isAvatar = img.classList.contains('user-avatar') ||
                     img.classList.contains('lb-avatar') ||
                     img.classList.contains('profile-avatar') ||
                     img.id === 'upAvatar' ||
                     img.id === 'pageAvatar' ||
                     img.src.includes('discordapp.com/avatars') ||
                     img.src.includes('discordapp.com/embed/avatars');

    if (isAvatar) {
        if (!img.src.includes('placeholder_pfp.webp')) {
            img.src = '/Assets/placeholder_pfp.webp';
        }
        return;
    }

    // 2. For general local .webp assets, fallback to .png if .webp is missing
    if (img.src.endsWith('.webp') && !img.src.includes('placeholder_pfp.webp')) {
        img.src = img.src.replace(/\.webp$/, '.png');
    }
}, true);

// --- Global Accessibility & Ease-of-Use Modal Manager (Click Outside + Escape Key) ---
function closeOverlayModal(overlayEl) {
    if (!overlayEl) return;
    overlayEl.classList.remove('active');
    if (overlayEl.id === 'gameModal') {
        const trailer = document.getElementById('modalTrailer');
        if (trailer) setTimeout(() => { trailer.src = ''; }, 200);
    }
    if (overlayEl.id === 'customConfirmModal' && pendingConfirmResolve) {
        const res = pendingConfirmResolve;
        pendingConfirmResolve = null;
        res(false);
    }
}

function toggleMobileMenu(e) {
    if (e) e.stopPropagation();
    const dropdown = document.getElementById('mobileDropdownMenu');
    const menuBtn = document.getElementById('mobileMenuToggleBtn');
    const menuIcon = document.getElementById('mobileMenuIcon');
    if (!dropdown) return;
    const isOpen = dropdown.classList.toggle('mobile-menu-open');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', String(isOpen));
    if (menuIcon) menuIcon.textContent = isOpen ? '✕' : '☰';
}

document.addEventListener('click', (e) => {
    // 1. Clicking directly on the dark .modal-overlay backdrop closes any modal
    if (e.target && e.target.classList && e.target.classList.contains('modal-overlay') && e.target.classList.contains('active')) {
        closeOverlayModal(e.target);
    }

    // 2. Clicking outside the mobile hamburger dropdown closes it
    const dropdown = document.getElementById('mobileDropdownMenu');
    const menuBtn = document.getElementById('mobileMenuToggleBtn');
    if (dropdown && dropdown.classList.contains('mobile-menu-open')) {
        if (!dropdown.contains(e.target) && (!menuBtn || !menuBtn.contains(e.target))) {
            dropdown.classList.remove('mobile-menu-open');
            if (menuBtn) {
                menuBtn.setAttribute('aria-expanded', 'false');
                menuBtn.innerHTML = '☰';
            }
        }
    }
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach(closeOverlayModal);
        if (typeof closeMobileLeaderboard === 'function') closeMobileLeaderboard();
        const dropdown = document.getElementById('mobileDropdownMenu');
        const menuBtn = document.getElementById('mobileMenuToggleBtn');
        if (dropdown) dropdown.classList.remove('mobile-menu-open');
        if (menuBtn) {
            menuBtn.setAttribute('aria-expanded', 'false');
            menuBtn.innerHTML = '☰';
        }
    }
});

// --- SETTINGS HELPER: MOBILE DEFAULTS TO LOW-SPEC BEFORE GSAP EVER INITIALIZES ---
window.isMobileViewport = function() {
    return window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
};

window.getNurtureSettings = function() {
    let parsed = {};
    try { parsed = JSON.parse(localStorage.getItem('nurture_settings') || '{}') || {}; } catch (e) {}
    return {
        showLb: parsed.showLb !== undefined ? Boolean(parsed.showLb) : true,
        lbSide: parsed.lbSide === 'left' ? 'left' : 'right',
        lowSpecMode: parsed.lowSpecMode !== undefined ? Boolean(parsed.lowSpecMode) : window.isMobileViewport(),
        themeMode: parsed.themeMode || 'dark',
        textScale: parsed.textScale || 'md',
        dyslexicFont: Boolean(parsed.dyslexicFont)
    };
};

// --- COMMISSIONED LEADERBOARD AVATAR FRAME HELPERS (1ST / 2ND / 3RD) ---
window.getRankFrameUrl = function(rank) {
    const r = Number(rank);
    if (r === 1) return '/Assets/1st_Blank.png';
    if (r === 2) return '/Assets/2nd_Blank.png';
    if (r === 3) return '/Assets/3rd_Blank.png';
    return '';
};

window.renderRankedAvatarHtml = function(avatarUrl, rank, size = 'lb') {
    const frameUrl = window.getRankFrameUrl(rank);
    const imgClass = size === 'profile' ? 'profile-avatar' : 'lb-avatar';
    const frameHtml = frameUrl
        ? `<img src="${frameUrl}" class="avatar-rank-overlay" alt="Rank #${Number(rank)} Frame" aria-hidden="true" onerror="this.style.display='none'">`
        : '';
    return `
        <span class="avatar-frame-wrap size-${size} ${frameUrl ? `has-rank-frame rank-frame-${Number(rank)}` : ''}">
            <img src="${avatarUrl}" class="${imgClass}" alt="User Avatar">
            ${frameHtml}
        </span>
    `;
};

window.applyAvatarRankOverlay = function(imgId, rank, size = 'profile') {
    const imgEl = document.getElementById(imgId);
    if (!imgEl) return;

    let wrap = imgEl.closest('.avatar-frame-wrap');
    if (!wrap) {
        wrap = document.createElement('span');
        wrap.className = `avatar-frame-wrap size-${size}`;
        imgEl.parentNode.insertBefore(wrap, imgEl);
        wrap.appendChild(imgEl);
    }

    const oldOverlay = wrap.querySelector('.avatar-rank-overlay');
    if (oldOverlay) oldOverlay.remove();
    wrap.classList.remove('has-rank-frame', 'rank-frame-1', 'rank-frame-2', 'rank-frame-3');

    const frameUrl = window.getRankFrameUrl(rank);
    if (frameUrl) {
        wrap.classList.add('has-rank-frame', `rank-frame-${Number(rank)}`);
        const overlay = document.createElement('img');
        overlay.src = frameUrl;
        overlay.className = 'avatar-rank-overlay';
        overlay.alt = `Rank #${Number(rank)} Frame`;
        overlay.setAttribute('aria-hidden', 'true');
        overlay.onerror = () => { overlay.style.display = 'none'; };
        wrap.appendChild(overlay);
    }
};

// --- GPU-Optimized Botanical Background Engine (Skipped Completely on Mobile/Low-Spec) ---
let botanicalBgInitialized = false;

window.initBotanicalBackground = function() {
    if (botanicalBgInitialized) return;
    if (window.getNurtureSettings().lowSpecMode) return;

    const bgContainer = document.querySelector('.background-container');
    if (!bgContainer || typeof gsap === 'undefined') return;
    botanicalBgInitialized = true;

    const layer = document.createElement('div');
    layer.className = 'floral-bg-layer';
    bgContainer.appendChild(layer);

    const flowerSvg = `<svg viewBox="0 0 64 64" width="100%" height="100%">
        <g fill="#b8a6e8" stroke="#4c3780" stroke-width="1.5">
            <path d="M32 6 C25 16, 22 24, 32 32 C42 24, 39 16, 32 6 Z"/>
            <path d="M32 6 C25 16, 22 24, 32 32 C42 24, 39 16, 32 6 Z" transform="rotate(72 32 32)"/>
            <path d="M32 6 C25 16, 22 24, 32 32 C42 24, 39 16, 32 6 Z" transform="rotate(144 32 32)"/>
            <path d="M32 6 C25 16, 22 24, 32 32 C42 24, 39 16, 32 6 Z" transform="rotate(216 32 32)"/>
            <path d="M32 6 C25 16, 22 24, 32 32 C42 24, 39 16, 32 6 Z" transform="rotate(288 32 32)"/>
        </g>
        <circle cx="32" cy="32" r="5" fill="#5e4796"/>
        <circle cx="32" cy="32" r="2.5" fill="#f6c85f"/>
    </svg>`;

    const singlePetalSvg = `<svg viewBox="0 0 32 32" width="100%" height="100%">
        <path d="M16 2 C8 12, 6 22, 16 30 C26 22, 24 12, 16 2 Z" fill="#9d8ec7" opacity="0.8"/>
    </svg>`;

    for (let i = 0; i < 8; i++) {
        const el = document.createElement('div');
        el.className = 'floating-petal';
        const isFullFlower = i % 2 === 0;
        const size = isFullFlower ? 22 : 14;
        el.style.width = `${size}px`;
        el.style.height = `${size}px`;
        el.innerHTML = isFullFlower ? flowerSvg : singlePetalSvg;
        layer.appendChild(el);

        gsap.set(el, { x: Math.random() * window.innerWidth, y: Math.random() * window.innerHeight, rotation: Math.random() * 360, force3D: true });

        gsap.to(el, {
            y: window.innerHeight + 50,
            rotation: `+=${240}`,
            duration: Math.random() * 16 + 16,
            ease: "none",
            repeat: -1,
            force3D: true,
            onRepeat: () => {
                gsap.set(el, { y: -50, x: Math.random() * window.innerWidth });
            }
        });
    }

    for (let i = 0; i < 6; i++) {
        const spore = document.createElement('div');
        spore.className = 'firefly-spore';
        spore.style.width = '4px';
        spore.style.height = '4px';
        layer.appendChild(spore);

        gsap.set(spore, { x: Math.random() * window.innerWidth, y: Math.random() * window.innerHeight, opacity: 0.4, force3D: true });

        gsap.to(spore, {
            y: `-=160`,
            opacity: 0.85,
            duration: Math.random() * 8 + 8,
            ease: "sine.inOut",
            yoyo: true,
            repeat: -1,
            force3D: true
        });
    }
};

document.addEventListener('DOMContentLoaded', () => {
    // Apply Low-Spec class immediately before any animations start
    const initialSettings = window.getNurtureSettings();
    document.body.classList.toggle('low-spec-mode', initialSettings.lowSpecMode);
    if (!initialSettings.lowSpecMode) {
        window.initBotanicalBackground();
    }
});

// --- Global Background Pause on Modal Open ---
document.addEventListener('DOMContentLoaded', () => {
    const modalObserver = new MutationObserver(() => {
        if (typeof gsap === 'undefined') return;
        
        // Checks if ANY modal on the screen has the 'active' class
        const anyModalActive = document.querySelectorAll('.modal-overlay.active').length > 0;
        
        if (anyModalActive) {
            gsap.globalTimeline.pause(); // Freezes all background frame rendering instantly
        } else {
            gsap.globalTimeline.play();  // Resumes seamlessly when the modal closes
        }
    });
    
    // Monitors the entire DOM for class changes on modals efficiently
    modalObserver.observe(document.body, { 
        attributes: true, 
        subtree: true, 
        attributeFilter: ['class'] 
    });
});

// --- AD VISIBILITY & SESSION DISMISSAL ENGINE ---
window.dismissAllAdsForSession = function() {
    sessionStorage.setItem('nurture_ads_dismissed', 'true');
    document.querySelectorAll('.nurture-ad-unit').forEach(el => {
        el.style.display = 'none';
    });
};

window.evaluateAdVisibility = function(user = null) {
    const dismissedThisSession = sessionStorage.getItem('nurture_ads_dismissed') === 'true';
    const isAdFreeMember = Boolean(user && user.isNurtureMember);
    const shouldHideAds = dismissedThisSession || isAdFreeMember;

    document.querySelectorAll('.nurture-ad-unit').forEach(el => {
        if (shouldHideAds) {
            el.style.display = 'none';
        } else {
            el.style.display = el.classList.contains('nurture-ad-bottom') ? 'flex' : 'flex';
        }
    });
};

window.syncUserPreferences = async function(payload) {
    const cachedUserRaw = localStorage.getItem('nurture_user_session');
    if (!cachedUserRaw) return;
    try {
        await fetch('/api/user/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
    } catch (e) {}
};

function getMobileTrophyBtnHtml() {
    if (!document.getElementById('leaderboardSidebar')) return '';
    return `
        <button type="button" class="social-button mobile-trophy-btn" onclick="openMobileLeaderboard()" title="View Leaderboard">
            <svg viewBox="0 0 24 24"><path d="M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94.63 1.5 1.98 2.63 3.61 2.96V19H7v2h10v-2h-4v-3.1c1.63-.33 2.98-1.46 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2zM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1z"/></svg>
        </button>
    `;
}

function getMobileHamburgerBtnHtml() {
    return `
        <button type="button" id="mobileMenuToggleBtn" class="mobile-menu-toggle" onclick="toggleMobileMenu(event)" aria-label="Toggle Navigation Menu" aria-expanded="false">
            <span id="mobileMenuIcon">☰</span>
            <span id="mobileMenuUnreadDot" class="mobile-unread-dot" style="display:none;"></span>
        </button>
    `;
}

// Global Auth Gate: Opens the themed Sign-In Modal instead of a browser alert()
window.openAuthPromptModal = function(actionText = 'perform this action') {
    const modal = document.getElementById('authPromptModal');
    const msgEl = document.getElementById('authPromptMessage');
    if (msgEl) {
        msgEl.textContent = `You need to sign in with Discord to ${actionText}.`;
    }
    if (modal) modal.classList.add('active');
};

window.requireAuth = function(actionText = 'continue') {
    try {
        const session = JSON.parse(localStorage.getItem('nurture_user_session') || '{}');
        if (session && session.discordId) return true;
    } catch (e) {}
    window.openAuthPromptModal(actionText);
    return false;
};

// --- GLOBAL CUSTOM ALERT & CONFIRM MODAL ENGINE (ZERO BROWSER ALERTS) ---
let pendingConfirmResolve = null;

window.showCustomAlert = function(message, title = 'Notice') {
    const modal = document.getElementById('customNoticeModal');
    const titleEl = document.getElementById('customNoticeTitle');
    const msgEl = document.getElementById('customNoticeMessage');
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message || '';
    if (modal) modal.classList.add('active');
};

window.closeCustomAlert = function() {
    const modal = document.getElementById('customNoticeModal');
    if (modal) modal.classList.remove('active');
};

window.showCustomConfirm = function(message, title = 'Confirm Action') {
    return new Promise((resolve) => {
        pendingConfirmResolve = resolve;
        const modal = document.getElementById('customConfirmModal');
        const titleEl = document.getElementById('customConfirmTitle');
        const msgEl = document.getElementById('customConfirmMessage');
        if (titleEl) titleEl.textContent = title;
        if (msgEl) msgEl.textContent = message || '';
        if (modal) modal.classList.add('active');
    });
};

window.resolveCustomConfirm = function(choice) {
    const modal = document.getElementById('customConfirmModal');
    if (modal) modal.classList.remove('active');
    if (pendingConfirmResolve) {
        const res = pendingConfirmResolve;
        pendingConfirmResolve = null;
        res(Boolean(choice));
    }
};

// Override native window.alert so no browser alert box can ever appear
window.alert = function(message) {
    window.showCustomAlert(String(message || ''), 'Nurture');
};

// --- GLOBAL CLICK THROTTLER & LOCALSTORAGE ZERO-REQUEST CACHE ENGINE ---
document.addEventListener('click', (e) => {
    const btn = e.target.closest('button, .btn-floral, .social-button, .star-btn, .item-fav-pill');
    if (!btn) return;
    const now = Date.now();
    const lastClick = Number(btn.getAttribute('data-last-click') || 0);
    if (now - lastClick < 550) {
        e.preventDefault();
        e.stopPropagation();
        return;
    }
    btn.setAttribute('data-last-click', String(now));
}, true);

// Fetches from localStorage first on page refresh so refreshes cost 0 Vercel requests
const isExplicitPageReload = (function() {
    try {
        const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        return Boolean(nav && nav.type === 'reload');
    } catch (e) { return false; }
})();

window.fetchWithLocalCache = async function(url, cacheKey, ttlMs = 5 * 60 * 1000, forceRefresh = false) {
    const shouldBypassCache = forceRefresh || isExplicitPageReload;
    if (!shouldBypassCache) {
        try {
            const raw = localStorage.getItem(cacheKey);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && parsed.timestamp && (Date.now() - parsed.timestamp) < ttlMs) {
                    return parsed.data;
                }
            }
        } catch (e) {}
    }

    const fetchUrl = shouldBypassCache
        ? `${url}${url.includes('?') ? '&' : '?'}_t=${Date.now()}`
        : url;
    const res = await fetch(fetchUrl, shouldBypassCache ? { cache: 'no-store' } : {});
    if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    try {
        localStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), data }));
    } catch (e) {}
    return data;
};

window.invalidateLocalCache = function(prefix = 'nurture_cache_') {
    try {
        Object.keys(localStorage).forEach(k => {
            if (k.startsWith(prefix)) localStorage.removeItem(k);
        });
    } catch (e) {}
};

// --- UI Render Helpers ---
function renderLoggedOutUI(container) {
    const settingsSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.06-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.73,8.87C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.06,0.94l-2.03,1.58c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.43-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.49-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/></svg>`;
    container.innerHTML = `
        <div class="banner-primary-actions">
            <div class="no-ads-cta-wrap">
                <a href="/auth/discord" class="social-button discord-button no-ads-pulse-btn" onclick="sessionStorage.removeItem('nurture_is_guest')">
                    <img src="https://cdn.simpleicons.org/discord/ffffff" alt="Discord Icon">
                    <span class="sub-text">Sign In</span>
                </a>
                <span class="no-ads-sub-label">Link Discord = No Ads FOREVER</span>
            </div>
            ${getMobileTrophyBtnHtml()}
            ${getMobileHamburgerBtnHtml()}
        </div>
        <div class="banner-secondary-actions" id="mobileDropdownMenu">
            <button type="button" class="social-button settings-button icon-only-btn" onclick="openSettingsModal()" title="Display & Accessibility Settings" aria-label="Settings">
                ${settingsSvg}
            </button>
            <a href="https://discord.gg/nurture" target="_blank" rel="noopener noreferrer" class="social-button nurture-discord-button">
                <img src="/Assets/nurture_icon.webp" alt="Nurture Discord"><span class="sub-text">Nurture Discord</span>
            </a>
            <a href="https://ko-fi.com/sorakoi" target="_blank" rel="noopener noreferrer" class="social-button kofi-button icon-only-btn" title="Support on Ko-fi" aria-label="Ko-fi">
                <img src="/Assets/kofi_icon.webp" alt="Ko-fi">
            </a>
        </div>
    `;
    window.evaluateAdVisibility(null);
}

window.getUserAvatarUrl = function(user) {
    if (!user) return '/Assets/placeholder_pfp.webp';
    if (user.customAvatar && /^https:\/\//i.test(user.customAvatar)) {
        return user.customAvatar;
    }
    if (user.avatar && /^https:\/\//i.test(user.avatar)) {
        return user.avatar;
    }
    if (user.avatar && user.discordId) {
        return `https://cdn.discordapp.com/avatars/${user.discordId}/${user.avatar}.webp`;
    }
    return '/Assets/placeholder_pfp.webp';
};

function renderLoggedInUI(container, user) {
    const avatarUrl = window.getUserAvatarUrl(user);
    const nurtureDiscordButton = user.isNurtureMember ? '' : `
        <div class="no-ads-cta-wrap">
            <a href="https://discord.gg/nurture" target="_blank" rel="noopener noreferrer" class="social-button nurture-discord-button no-ads-pulse-btn">
                <img src="/Assets/nurture_icon.webp" alt="Nurture Discord"><span class="sub-text">Nurture Discord</span>
            </a>
            <span class="no-ads-sub-label">Join Server = No Ads FOREVER</span>
        </div>
    `;
    
    const mailboxSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/></svg>`;
    const settingsSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.06-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.73,8.87C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.06,0.94l-2.03,1.58c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.43-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.49-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/></svg>`;
    const signOutDoorSvg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z"/></svg>`;
    
    container.innerHTML = `
        <div class="banner-primary-actions">
            <div class="user-profile-badge" style="cursor:pointer;" onclick="window.location.href='/profile/${user.discordId}'" title="Open My Profile (${user.username})">
                <img src="${avatarUrl}" class="user-avatar" alt="${user.username}">
                <span class="user-name">${user.username}</span>
                <a href="/auth/logout" class="sign-out-btn desktop-only-signout" title="Sign Out" aria-label="Sign Out" onclick="event.stopPropagation(); clearCachedAuth()">
                    ${signOutDoorSvg}
                </a>
            </div>
            ${getMobileTrophyBtnHtml()}
            ${getMobileHamburgerBtnHtml()}
        </div>
        <div class="banner-secondary-actions" id="mobileDropdownMenu">
            <button type="button" class="social-button mailbox-button icon-only-btn" onclick="openMailboxModal()" title="Mailbox" aria-label="Mailbox">
                ${mailboxSvg}
                <span id="unreadBadge" class="mailbox-unread-pill">0</span>
            </button>
            <button type="button" class="social-button settings-button icon-only-btn" onclick="openSettingsModal()" title="Display & Accessibility Settings" aria-label="Settings">
                ${settingsSvg}
            </button>
            ${nurtureDiscordButton}
            <a href="https://ko-fi.com/sorakoi" target="_blank" rel="noopener noreferrer" class="social-button kofi-button icon-only-btn" title="Support on Ko-fi" aria-label="Ko-fi">
                <img src="/Assets/kofi_icon.webp" alt="Ko-fi">
            </a>
            <a href="/auth/logout" class="social-button blossom mobile-only-signout" onclick="clearCachedAuth()">
                ${signOutDoorSvg} <span class="sub-text">Sign Out</span>
            </a>
        </div>
    `;
    window.evaluateAdVisibility(user);
    fetchUnreadMailCount();
}

async function fetchUnreadMailCount(force = false) {
    try {
        const TEN_MINS = 10 * 60 * 1000;
        const cachedAt = Number(sessionStorage.getItem('nurture_mail_checked_at') || 0);
        const cachedCount = Number(sessionStorage.getItem('nurture_unread_mail_count') || 0);

        if (!force && cachedAt > 0 && (Date.now() - cachedAt) < TEN_MINS) {
            const badge = document.getElementById('unreadBadge');
            const mobileDot = document.getElementById('mobileMenuUnreadDot');
            if (badge) {
                badge.textContent = cachedCount;
                badge.style.display = cachedCount > 0 ? 'inline-flex' : 'none';
            }
            if (mobileDot) {
                mobileDot.style.display = cachedCount > 0 ? 'block' : 'none';
            }
            return;
        }

        const res = await fetch('/api/mailbox');
        if (!res.ok) return;
        const mail = await res.json();
        const unread = mail.filter(m => !m.read && m.direction === 'INBOUND').length;

        sessionStorage.setItem('nurture_mail_checked_at', String(Date.now()));
        sessionStorage.setItem('nurture_unread_mail_count', String(unread));

        const badge = document.getElementById('unreadBadge');
        const mobileDot = document.getElementById('mobileMenuUnreadDot');
        if (badge) {
            badge.textContent = unread;
            badge.style.display = unread > 0 ? 'inline-flex' : 'none';
        }
        if (mobileDot) {
            mobileDot.style.display = unread > 0 ? 'block' : 'none';
        }
    } catch (e) {}
}

function clearCachedAuth() {
    localStorage.removeItem('nurture_user_session');
    sessionStorage.removeItem('nurture_auth_verified_at');
    sessionStorage.removeItem('nurture_is_guest');
}

function initAuth() {
    const authContainer = document.getElementById('authContainer');
    if (!authContainer) return;

    const cachedUserRaw = localStorage.getItem('nurture_user_session');
    if (cachedUserRaw) {
        try {
            const parsedUser = JSON.parse(cachedUserRaw);
            renderLoggedInUI(authContainer, parsedUser);
        } catch (e) {
            clearCachedAuth();
            renderLoggedOutUI(authContainer);
        }
    } else {
        renderLoggedOutUI(authContainer);
    }

    // Avoid hitting /api/auth/me on every single page navigation if we already verified this session recently
    const TEN_MINUTES = 10 * 60 * 1000;
    const lastVerified = Number(sessionStorage.getItem('nurture_auth_verified_at') || 0);
    if (sessionStorage.getItem('nurture_is_guest') === 'true' && !cachedUserRaw) {
        return;
    }
    if (cachedUserRaw && (Date.now() - lastVerified) < TEN_MINUTES) {
        window.dispatchEvent(new CustomEvent('nurtureUserSynced', { detail: JSON.parse(cachedUserRaw) }));
        return;
    }

    fetch('/api/auth/me')
        .then(res => res.json())
        .then(data => {
            if (data && data.authenticated && data.user) {
                sessionStorage.removeItem('nurture_is_guest');
                sessionStorage.setItem('nurture_auth_verified_at', String(Date.now()));
                localStorage.setItem('nurture_user_session', JSON.stringify(data.user));
                renderLoggedInUI(authContainer, data.user);

                if (data.user.settings) {
                    const localSettings = JSON.parse(localStorage.getItem('nurture_settings') || '{}');
                    const mergedSettings = { ...localSettings, ...data.user.settings };
                    localStorage.setItem('nurture_settings', JSON.stringify(mergedSettings));
                    applySettings();
                }

                if (data.user.collapsedChangelogId !== undefined) {
                    if (data.user.collapsedChangelogId) {
                        localStorage.setItem('nurture_collapsed_changelog_id', data.user.collapsedChangelogId);
                    } else {
                        localStorage.removeItem('nurture_collapsed_changelog_id');
                    }
                    if (typeof initChangelogs === 'function') initChangelogs();
                }

                if (data.user.starredSubItems && typeof data.user.starredSubItems === 'object') {
                    for (const [gId, itemIds] of Object.entries(data.user.starredSubItems)) {
                        localStorage.setItem(`nurture_fav_items_${gId}`, JSON.stringify(itemIds));
                    }
                }

                if (data.user.copiedCoupons && typeof data.user.copiedCoupons === 'object') {
                    for (const [gId, codes] of Object.entries(data.user.copiedCoupons)) {
                        localStorage.setItem(`nurture_copied_codes_${gId}`, JSON.stringify(codes));
                    }
                }

                window.dispatchEvent(new CustomEvent('nurtureUserSynced', { detail: data.user }));
            } else {
                clearCachedAuth();
                sessionStorage.setItem('nurture_is_guest', 'true');
                renderLoggedOutUI(authContainer);
            }
        }).catch(() => {});
}
document.addEventListener('DOMContentLoaded', initAuth);

document.addEventListener('DOMContentLoaded', () => {
    // 1. Inject Mobile Leaderboard Close Button & Backdrop if page has a Leaderboard
    const lbSidebar = document.getElementById('leaderboardSidebar');
    if (lbSidebar && !lbSidebar.querySelector('.lb-mobile-close')) {
        const closeBtn = document.createElement('button');
        closeBtn.className = 'lb-mobile-close';
        closeBtn.innerHTML = '×';
        closeBtn.onclick = closeMobileLeaderboard;
        lbSidebar.prepend(closeBtn);

        const lbBackdrop = document.createElement('div');
        lbBackdrop.id = 'mobileLbBackdrop';
        lbBackdrop.className = 'mobile-lb-backdrop';
        lbBackdrop.onclick = closeMobileLeaderboard;
        document.body.appendChild(lbBackdrop);
    }
    // 1.5 Inject (?) Point Weights Help Button next to "Top Contributors" / "Game Leaderboard"
    const lbHeader = document.querySelector('.lb-header');
    if (lbHeader && !lbHeader.querySelector('.lb-help-btn')) {
        const helpBtn = document.createElement('button');
        helpBtn.type = 'button';
        helpBtn.className = 'lb-help-btn';
        helpBtn.title = 'How Contribution Points Work';
        helpBtn.setAttribute('aria-label', 'View Contribution Point Weights');
        helpBtn.textContent = '?';
        helpBtn.onclick = (e) => {
            e.stopPropagation();
            openPointWeightsModal();
        };
        lbHeader.appendChild(helpBtn);
    }

    // 2. Inject Upgraded Botanical Modals (Mailbox, Compose, Profile, Settings)
    const modalWrapper = document.createElement('div');
    modalWrapper.innerHTML = `
        <div id="mailboxModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 640px;">
                <button class="modal-close" onclick="closeMailboxModal()">×</button>
                <h2 class="modal-title" style="display: flex; justify-content: space-between; align-items: center; padding-right: 42px; gap: 10px;">
                    <span>Mailbox</span>
                    <button type="button" class="btn-floral" onclick="markAllRead()" style="min-height: 32px; font-size: 0.48em; padding: 5px 12px;">✓ Mark All Read</button>
                </h2>
                <div class="mail-filter-tabs" role="tablist">
                    <button type="button" class="mail-filter-tab active" data-mail-filter="all" onclick="setMailboxFilter('all')">All</button>
                    <button type="button" class="mail-filter-tab" data-mail-filter="staff" onclick="setMailboxFilter('staff')">Staff Mail</button>
                    <button type="button" class="mail-filter-tab" data-mail-filter="contrib" onclick="setMailboxFilter('contrib')">Contributions</button>
                </div>
                <div id="mailboxContent" style="max-height: 390px; overflow-y: auto; margin-bottom: 14px; padding-right: 4px;">Loading messages...</div>
                <button type="button" class="btn-floral blossom" style="width:100%; padding:11px;" onclick="openComposeModal()">✉ New Message to Staff</button>
            </div>
        </div>
        <div id="composeModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 500px;">
                <button class="modal-close" onclick="closeComposeModal()">×</button>
                <h2 class="modal-title" id="composeModalTitle">Message Staff</h2>
                <div id="composeThreadBanner" style="display:none; font-size:0.8em; color:#ffd147; background:rgba(255,209,71,0.1); border:1px solid rgba(255,209,71,0.35); border-radius:10px 3px 10px 3px; padding:6px 10px; margin-bottom:10px;"></div>
                <input type="text" id="mailSubject" class="floral-input" placeholder="Subject (Optional)..." style="margin-bottom:12px;">
                <div class="req-field-row">
                    <textarea id="mailContent" class="floral-textarea" placeholder="Write your message here..." style="height:130px; resize:none;"></textarea>
                    <span class="req-icon" title="Required Field">
                        <svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>
                    </span>
                </div>
                <button type="button" class="btn-floral blossom" style="width:100%; margin-top:14px; padding:12px;" onclick="sendMail()">Send Message</button>
            </div>
        </div>
        <div id="userProfileModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 500px;">
                <button class="modal-close" onclick="closeUserProfileModal()">×</button>
                <div style="display:flex; align-items:center; gap: 15px; margin-bottom: 16px;">
                    <img id="upAvatar" src="/Assets/placeholder.webp" style="width: 60px; height: 60px; border-radius: 50%; border: 2px solid #9d8ec7; object-fit: cover;">
                    <div>
                        <h2 class="modal-title" style="margin:0; border:none; padding:0 0 6px 0;" id="upUsername">Loading...</h2>
                        <div id="upPoints" style="display:flex; align-items:center; gap:8px;">...</div>
                    </div>
                </div>
                <a id="upViewProfileBtn" href="#" class="btn-floral pollen" style="width: 100%; box-sizing: border-box; margin-bottom: 16px; padding: 10px; display: none;">
                    View My Profile
                </a>
                <div style="display:flex; justify-content:space-between; align-items:center; border-bottom: 1px solid rgba(157, 142, 199, 0.28); padding-bottom: 8px; margin-bottom: 10px; gap: 8px; flex-wrap: wrap;">
                    <h3 style="margin: 0; color: #d0c2f7; font-size: 1.05em;">✿ Approved Contributions</h3>
                    <div style="display:inline-flex; background:#120e1c; border:1px solid rgba(157,142,199,0.3); border-radius:10px 3px 10px 3px; padding:2px; gap:2px;">
                        <button type="button" id="upSortRecentBtn" class="logic-btn active" style="padding:3px 8px; font-size:0.72em;" onclick="renderModalContributions('recent')">Recent</button>
                        <button type="button" id="upSortMostBtn" class="logic-btn" style="padding:3px 8px; font-size:0.72em;" onclick="renderModalContributions('most')">Most</button>
                    </div>
                </div>
                <div id="upContributions" style="max-height: 300px; overflow-y: auto; padding-right: 5px;"></div>
            </div>
        </div>
        <div id="settingsModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 480px;">
                <button class="modal-close" onclick="closeSettingsModal()">×</button>
                <h2 class="modal-title">Display & Accessibility</h2>

                <label class="floral-setting-card">
                    <div>
                        <div style="font-weight:bold; color:#f4f0ff;">Color Theme</div>
                        <div style="font-size:0.75em; color:#a99ec7;">Switch between Twilight Dark, Light, or High-Contrast</div>
                    </div>
                    <select id="selectThemeMode" class="floral-select" style="width: auto; padding: 8px 14px;" onchange="saveSettings()">
                        <option value="dark">Twilight Dark</option>
                        <option value="light">Daylight (Light)</option>
                        <option value="contrast">High Contrast</option>
                    </select>
                </label>

                <label class="floral-setting-card">
                    <div>
                        <div style="font-weight:bold; color:#f4f0ff;">Text Size</div>
                        <div style="font-size:0.75em; color:#a99ec7;">Scale text and interface labels across the site</div>
                    </div>
                    <select id="selectTextScale" class="floral-select" style="width: auto; padding: 8px 14px;" onchange="saveSettings()">
                        <option value="sm">Small (90%)</option>
                        <option value="md" selected>Default (100%)</option>
                        <option value="lg">Large (115%)</option>
                        <option value="xl">Extra Large (130%)</option>
                    </select>
                </label>

                <label class="floral-setting-card">
                    <div>
                        <div style="font-weight:bold; color:#f4f0ff;">OpenDyslexic Font</div>
                        <div style="font-size:0.75em; color:#a99ec7;">Use weighted dyslexic-friendly typography</div>
                    </div>
                    <input type="checkbox" id="toggleDyslexicFont" class="floral-checkbox" onchange="saveSettings()">
                </label>

                <label class="floral-setting-card">
                    <div>
                        <div style="font-weight:bold; color:#f4f0ff;">Show Leaderboard Panel</div>
                        <div style="font-size:0.75em; color:#a99ec7;">Display contributor rankings on desktop</div>
                    </div>
                    <input type="checkbox" id="toggleLeaderboard" class="floral-checkbox" checked onchange="saveSettings()">
                </label>

                <label class="floral-setting-card">
                    <div>
                        <div style="font-weight:bold; color:#f4f0ff;">Leaderboard Position</div>
                        <div style="font-size:0.75em; color:#a99ec7;">Choose which side the panel blooms</div>
                    </div>
                    <select id="selectLbSide" class="floral-select" style="width: auto; padding: 8px 14px;" onchange="saveSettings()">
                        <option value="right">Right Side</option>
                        <option value="left">Left Side</option>
                    </select>
                </label>

                <label class="floral-setting-card">
                    <div>
                        <div style="font-weight:bold; color:#f6c85f;">Low-Spec / Reduced Motion</div>
                        <div style="font-size:0.75em; color:#a99ec7;">Disables floating background animations for performance & motion sensitivity</div>
                    </div>
                    <input type="checkbox" id="toggleLowSpec" class="floral-checkbox" onchange="saveSettings()">
                </label>

                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-top:14px; padding-top:12px; border-top:1px solid rgba(168,139,250,0.25);">
                    <button type="button" class="btn-floral" style="min-height:34px; padding:6px 12px; font-size:0.78em;" onclick="closeSettingsModal(); window.startNurtureTour(true);">
                        🧭 Replay Tutorial
                    </button>
                    <button type="button" class="btn-floral blossom" style="min-height:34px; padding:6px 12px; font-size:0.78em;" onclick="openAccessibilityReportModal()">
                        🏳️ Report Issue
                    </button>
                </div>
            </div>
        </div>
        <div id="authPromptModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 420px; text-align: center;">
                <button class="modal-close" onclick="document.getElementById('authPromptModal').classList.remove('active')">×</button>
                <h2 class="modal-title">Sign In Required</h2>
                <p id="authPromptMessage" style="color: #e5dcff; font-size: 0.98em; line-height: 1.5; margin: 14px 0 22px 0;">
                    You need to sign in with Discord to perform this action.
                </p>
                <div style="display: flex; gap: 12px; justify-content: center;">
                    <a href="/auth/discord" class="social-button discord-button" style="flex: 1; justify-content: center;">
                        <img src="https://cdn.simpleicons.org/discord/ffffff" alt="Discord Icon">
                        <span class="sub-text">Sign In</span>
                    </a>
                    <button type="button" class="btn-floral" style="flex: 1;" onclick="document.getElementById('authPromptModal').classList.remove('active')">
                        Cancel
                    </button>
                </div>
            </div>
        </div>
        <div id="customNoticeModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 420px; text-align: center;">
                <button class="modal-close" onclick="closeCustomAlert()">×</button>
                <h2 class="modal-title" id="customNoticeTitle">Notice</h2>
                <p id="customNoticeMessage" style="color: #e5dcff; font-size: 0.98em; line-height: 1.5; margin: 14px 0 22px 0; white-space: pre-wrap;"></p>
                <button type="button" class="btn-floral pollen" style="width: 100%; padding: 11px;" onclick="closeCustomAlert()">
                    OK
                </button>
            </div>
        </div>
        <div id="customConfirmModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 440px; text-align: center;">
                <button class="modal-close" onclick="resolveCustomConfirm(false)">×</button>
                <h2 class="modal-title" id="customConfirmTitle">Confirm Action</h2>
                <p id="customConfirmMessage" style="color: #e5dcff; font-size: 0.98em; line-height: 1.5; margin: 14px 0 22px 0; white-space: pre-wrap;"></p>
                <div style="display: flex; gap: 12px; justify-content: center;">
                    <button type="button" class="btn-floral pollen" style="flex: 1; padding: 11px;" onclick="resolveCustomConfirm(true)">
                        Yes, Continue
                    </button>
                    <button type="button" class="btn-floral" style="flex: 1; padding: 11px;" onclick="resolveCustomConfirm(false)">
                        Cancel
                    </button>
                </div>
            </div>
        </div>
        <div id="pointWeightsModal" class="modal-overlay">
            <div class="modal-window" style="max-width: 460px;">
                <button class="modal-close" onclick="document.getElementById('pointWeightsModal').classList.remove('active')">×</button>
                <h2 class="modal-title">🏆 Contribution Point Weights</h2>
                <p style="color: #d0c2f7; font-size: 0.88em; margin: 0 0 12px 0; line-height: 1.45;">
                    Earn points automatically whenever your suggested links, guides, or updates are approved by staff:
                </p>
                <div id="pointWeightsContainer" class="weights-list">Loading point weights...</div>
            </div>
        </div>
    `;
    document.body.appendChild(modalWrapper);
    // Enhance all modals and close buttons with ARIA accessibility attributes
    document.querySelectorAll('.modal-overlay').forEach(modal => {
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
    });
    document.querySelectorAll('.modal-close').forEach(btn => {
        btn.setAttribute('aria-label', 'Close modal');
    });
    setTimeout(applySettings, 100);
});

function openMobileLeaderboard() {
    const lb = document.getElementById('leaderboardSidebar');
    const backdrop = document.getElementById('mobileLbBackdrop');
    if (lb) lb.classList.add('mobile-open');
    if (backdrop) backdrop.classList.add('active');
}

function closeMobileLeaderboard() {
    const lb = document.getElementById('leaderboardSidebar');
    const backdrop = document.getElementById('mobileLbBackdrop');
    if (lb) lb.classList.remove('mobile-open');
    if (backdrop) backdrop.classList.remove('active');
}

function openMailboxModal() { 
    document.getElementById('mailboxModal').classList.add('active'); 
    document.getElementById('mailboxContent').innerHTML = '<p style="color:#a99ec7; text-align:center;">Loading messages...</p>';
    setTimeout(loadMailboxMessages, 50); 
}

let cachedMailboxItems = [];
let activeMailboxFilter = 'all'; // 'all' | 'staff' | 'contrib'

function setMailboxFilter(filterMode) {
    activeMailboxFilter = filterMode;
    document.querySelectorAll('.mail-filter-tab').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-mail-filter') === filterMode);
    });
    renderMailboxTree();
}

async function markAsRead(id, element) {
    try {
        await fetch('/api/mailbox/mark-read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageIds: [id] })
        });
        const cached = cachedMailboxItems.find(m => String(m.id) === String(id));
        if (cached) cached.read = true;

        if (element) {
            element.classList.remove('unread');
            element.onclick = null;
            const badge = element.querySelector('.new-badge');
            if (badge) badge.style.display = 'none';
            const group = element.closest('.mail-thread-group');
            if (group && group.querySelectorAll('.mail-reply-node.unread').length === 0) {
                group.classList.remove('has-unread');
                const rootBadge = group.querySelector('.mail-thread-header .new-badge');
                if (rootBadge) rootBadge.style.display = 'none';
            }
        }
        sessionStorage.removeItem('nurture_mail_checked_at');
        fetchUnreadMailCount(true);
    } catch (e) {}
}

async function markAllRead() {
    try {
        await fetch('/api/mailbox/mark-read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageIds: [] }) });
        loadMailboxMessages(); 
        document.getElementById('unreadBadge').style.display = 'none';
        sessionStorage.removeItem('nurture_mail_checked_at');
        const mobileDot = document.getElementById('mobileMenuUnreadDot');
        if (mobileDot) mobileDot.style.display = 'none';
    } catch (e) {
        window.showCustomAlert("Failed to mark messages as read.", "Mailbox Error");
    }
}

function toggleMailThreadGroup(headerEl) {
    const group = headerEl.closest('.mail-thread-group');
    if (!group) return;
    group.classList.toggle('is-collapsed');
}

function renderMailboxTree() {
    const container = document.getElementById('mailboxContent');
    if (!container) return;

    const escapeMail = (text) => (text || '').toString().replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

    if (!cachedMailboxItems || cachedMailboxItems.length === 0) {
        container.innerHTML = '<p style="color:#a99ec7; text-align:center; padding: 24px 0;">Your mailbox is peaceful and empty.</p>';
        return;
    }

    // 1. Build parent -> children map
    const byId = new Map();
    cachedMailboxItems.forEach(item => byId.set(String(item.id), item));

    const roots = [];
    const childrenByParent = new Map();

    cachedMailboxItems.forEach(item => {
        const pId = item.parentId ? String(item.parentId) : null;
        if (pId && byId.has(pId)) {
            if (!childrenByParent.has(pId)) childrenByParent.set(pId, []);
            childrenByParent.get(pId).push(item);
        } else {
            roots.push(item);
        }
    });

    // 2. Build thread objects sorted by most recent activity (root OR latest reply)
    let threads = roots.map(root => {
        const replies = (childrenByParent.get(String(root.id)) || [])
            .slice()
            .sort((a, b) => new Date(a.date) - new Date(b.date)); // Chronological oldest -> newest inside tree

        const latestActivityMs = Math.max(
            new Date(root.date).getTime() || 0,
            ...replies.map(r => new Date(r.date).getTime() || 0)
        );
        const isContrib = root.direction === 'OUTBOUND_CONTRIBUTION';
        const rootUnread = !root.read && root.direction === 'INBOUND';
        const hasUnreadChild = replies.some(r => !r.read && r.direction === 'INBOUND');

        return {
            root,
            replies,
            latestActivityMs,
            isContrib,
            hasUnread: rootUnread || hasUnreadChild
        };
    });

    if (activeMailboxFilter === 'contrib') {
        threads = threads.filter(t => t.isContrib);
    } else if (activeMailboxFilter === 'staff') {
        threads = threads.filter(t => !t.isContrib);
    }

    threads.sort((a, b) => {
        if (a.hasUnread !== b.hasUnread) return b.hasUnread ? 1 : -1;
        return b.latestActivityMs - a.latestActivityMs;
    });

    if (threads.length === 0) {
        container.innerHTML = '<p style="color:#a99ec7; text-align:center; padding: 24px 0;">No messages in this tab yet.</p>';
        return;
    }

    container.innerHTML = threads.map(t => {
        const r = t.root;
        const isStandaloneInbound = r.direction === 'INBOUND';
        const rootUnread = !r.read && isStandaloneInbound;
        const previewText = (r.content || '').replace(/\s+/g, ' ').trim().substring(0, 95);

        let statusBadge = '';
        if (t.isContrib) {
            const st = (r.status || 'pending').toUpperCase();
            const bg = st === 'APPROVED' ? 'rgba(92, 214, 154, 0.18)' : st === 'REJECTED' ? 'rgba(232, 93, 150, 0.18)' : 'rgba(255, 209, 71, 0.18)';
            const border = st === 'APPROVED' ? '#5cd69a' : st === 'REJECTED' ? '#e85d96' : '#ffd147';
            statusBadge = `<span class="floral-badge" style="margin:0; background:${bg}; color:${border}; border:1px solid ${border};">${st}</span>`;
        } else {
            statusBadge = `<span class="floral-badge" style="margin:0; background:rgba(168,139,250,0.16); color:#d0c2f7; border:1px solid rgba(168,139,250,0.4);">${isStandaloneInbound ? 'STAFF' : 'MAIL'}</span>`;
        }

        const newBadge = t.hasUnread ? `<span class="floral-badge new-badge" style="margin:0; background:#e85d96; color:#fff;">NEW</span>` : '';
        const replyCountPill = t.replies.length > 0
            ? `<span class="mail-reply-count-pill">${t.replies.length} ${t.replies.length === 1 ? 'reply' : 'replies'}</span>`
            : '';

        const repliesHtml = t.replies.length > 0 ? `
            <div class="mail-tree-children">
                ${t.replies.map(child => {
                    const childUnread = !child.read && child.direction === 'INBOUND';
                    const senderHtml = child.direction === 'INBOUND'
                        ? `<span style="display:inline-flex; align-items:center; gap:6px;"><img src="${escapeMail(child.adminAvatar || 'https://cdn.discordapp.com/embed/avatars/0.webp')}" style="width:18px; height:18px; border-radius:50%; object-fit:cover; border:1px solid #9d8ec7;"><b>${escapeMail(child.adminUsername || 'Staff')}</b></span>`
                        : `<b>You</b>`;
                    return `
                        <div class="mail-reply-node ${childUnread ? 'unread' : ''}" ${childUnread ? `onclick="markAsRead('${escapeMail(child.id)}', this)"` : ''}>
                            <div class="mail-reply-header">
                                <div style="display:flex; align-items:center; gap:6px;">
                                    ${senderHtml}
                                    ${child.subject ? `<span style="color:#ffd147;">• ${escapeMail(child.subject)}</span>` : ''}
                                    ${childUnread ? `<span class="floral-badge new-badge" style="margin:0; background:#e85d96; color:#fff;">NEW</span>` : ''}
                                </div>
                                <span class="mail-thread-date">${new Date(child.date).toLocaleDateString()}</span>
                            </div>
                            <div class="mail-reply-content">${escapeMail(child.content)}</div>
                        </div>
                    `;
                }).join('')}
            </div>
        ` : '';

        // Allow replying directly inside user-initiated Staff Mail threads
        const replyFooterHtml = (!t.isContrib && r.direction === 'OUTBOUND') ? `
            <div class="mail-thread-footer">
                <button type="button" class="mail-inline-reply-btn" onclick="openComposeModal('${escapeMail(r.id)}', '${escapeMail(r.subject).replace(/'/g, "\\'")}')">
                    ↩ Reply in Thread
                </button>
            </div>
        ` : '';

        const headerClickAction = rootUnread
            ? `toggleMailThreadGroup(this); markAsRead('${escapeMail(r.id)}', this.closest('.mail-thread-group'));`
            : `toggleMailThreadGroup(this);`;

        return `
            <div class="mail-thread-group ${t.hasUnread ? 'has-unread' : 'is-collapsed'}">
                <div class="mail-thread-header" onclick="${headerClickAction}">
                    <div class="mail-thread-header-left">
                        <span class="mail-tree-chevron">▾</span>
                        ${statusBadge}
                        <div class="mail-thread-title-wrap">
                            <div class="mail-thread-subject">${escapeMail(r.subject || 'Message')}</div>
                            <div class="mail-thread-preview">${escapeMail(previewText)}</div>
                        </div>
                    </div>
                    <div class="mail-thread-meta-right">
                        ${newBadge}
                        ${replyCountPill}
                        <span class="mail-thread-date">${new Date(t.latestActivityMs).toLocaleDateString()}</span>
                    </div>
                </div>
                <div class="mail-thread-body">
                    <div class="mail-root-content">${escapeMail(r.content)}</div>
                    ${repliesHtml}
                    ${replyFooterHtml}
                </div>
            </div>
        `;
    }).join('');
}

async function loadMailboxMessages() {
    const container = document.getElementById('mailboxContent');
    try {
        const res = await fetch('/api/mailbox');
        const mail = await res.json();
        window.invalidateLocalCache();
        cachedMailboxItems = Array.isArray(mail) ? mail : [];
        renderMailboxTree();
    } catch (e) {
        if (container) container.innerHTML = '<p style="color:#d96b98; text-align:center;">Failed to load mailbox.</p>';
    }
}

async function sendMail() {
    const subject = document.getElementById('mailSubject').value;
    const content = document.getElementById('mailContent').value;
    if (!content.trim()) return window.showCustomAlert('Message content cannot be blank.', 'Missing Message');
    try {
        const res = await fetch('/api/mailbox/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subject, content, parentId: activeReplyParentId })
        });
        if (res.ok) {
            const wasReply = Boolean(activeReplyParentId);
            activeReplyParentId = null;
            closeComposeModal();
            document.getElementById('mailSubject').value = '';
            document.getElementById('mailContent').value = '';
            if (document.getElementById('mailboxModal')?.classList.contains('active')) {
                loadMailboxMessages();
            }
            window.showCustomAlert(
                wasReply ? 'Your reply has been added to the thread and sent to staff!' : 'Your message has been sent to the staff on Discord!',
                'Message Sent'
            );
        } else {
            const err = await res.json().catch(() => ({}));
            window.showCustomAlert(err.error || 'Failed to send message.', 'Error');
        }
    } catch (e) {
        window.showCustomAlert('Failed to send message.', 'Error');
    }
}

function closeMailboxModal() { document.getElementById('mailboxModal').classList.remove('active'); }
function closeComposeModal() { document.getElementById('composeModal').classList.remove('active'); }
function openSettingsModal() { document.getElementById('settingsModal').classList.add('active'); }
function closeSettingsModal() { document.getElementById('settingsModal').classList.remove('active'); }
let activeReplyParentId = null;

function openComposeModal(parentId = null, prefillSubject = '') {
    activeReplyParentId = parentId || null;
    const titleEl = document.getElementById('composeModalTitle');
    const bannerEl = document.getElementById('composeThreadBanner');
    const subjEl = document.getElementById('mailSubject');

    if (activeReplyParentId) {
        if (titleEl) titleEl.textContent = 'Reply in Thread';
        if (bannerEl) {
            bannerEl.textContent = `Replying to: ${prefillSubject || 'Staff Thread'}`;
            bannerEl.style.display = 'block';
        }
        if (subjEl) {
            subjEl.value = prefillSubject || 'Staff Thread';
            subjEl.readOnly = true;
        }
    } else {
        if (titleEl) titleEl.textContent = 'Message Staff';
        if (bannerEl) bannerEl.style.display = 'none';
        if (subjEl) {
            subjEl.readOnly = false;
            if (prefillSubject) subjEl.value = prefillSubject;
        }
    }
    document.getElementById('composeModal').classList.add('active');
}
async function openPointWeightsModal() {
    const modal = document.getElementById('pointWeightsModal');
    const container = document.getElementById('pointWeightsContainer');
    if (!modal || !container) return;
    modal.classList.add('active');

    let weights = {
        CREATE_GAME: 2,
        CREATE_GUIDE: 2,
        CREATE_MOD: 2,
        CREATE_ASSET: 2,
        EDIT_GAME_INFO: 2,
        EDIT_GUIDE: 2,
        EDIT_MOD: 2,
        EDIT_ASSET: 2,
        CREATE_COMMUNITY: 2,
        CREATE_COUPON: 2,
        EDIT_COMMUNITY: 1,
        REPORT_EXPIRED_COUPON: 1,
        RATE_GAME: 1
    };

    try {
        const res = await fetch('/api/point-weights');
        if (res.ok) weights = await res.json();
    } catch (e) {}

    const labels = [
        { key: 'CREATE_GAME', label: 'Suggest a New Game' },
        { key: 'CREATE_GUIDE', label: 'Add a Guide or Tool' },
        { key: 'CREATE_MOD', label: 'Add a New Mod' },
        { key: 'CREATE_ASSET', label: 'Add Raw Assets' },
        { key: 'CREATE_COMMUNITY', label: 'Add a Community Link' },
        { key: 'CREATE_COUPON', label: 'Add a Live Coupon Code' },
        { key: 'EDIT_GAME_INFO', label: 'Edit Game Overview / Info / Links' },
        { key: 'EDIT_GUIDE', label: 'Update an Existing Guide / Mod / Asset' },
        { key: 'REPORT_EXPIRED_COUPON', label: 'Report an Expired Coupon Code' },
        { key: 'RATE_GAME', label: 'Rate a Game (First Vote per Game)' }
    ];

    container.innerHTML = labels.map(item => {
        const pts = weights[item.key] !== undefined ? weights[item.key] : (weights.DEFAULT || 1);
        return `
            <div class="weight-row">
                <span style="color: #f4f0ff; font-weight: bold;">${item.label}</span>
                <span class="weight-pts-badge">+${pts} pt${pts !== 1 ? 's' : ''}</span>
            </div>
        `;
    }).join('');
}

let cachedModalContributions = [];
let cachedModalGamePoints = {};
let currentModalContribSort = 'recent'; // 'recent' | 'most'

function renderModalContributions(sortMode = 'recent') {
    currentModalContribSort = sortMode;
    const recentBtn = document.getElementById('upSortRecentBtn');
    const mostBtn = document.getElementById('upSortMostBtn');
    if (recentBtn) recentBtn.classList.toggle('active', sortMode === 'recent');
    if (mostBtn) mostBtn.classList.toggle('active', sortMode === 'most');

    const container = document.getElementById('upContributions');
    if (!container) return;

    if (!cachedModalContributions || cachedModalContributions.length === 0) {
        container.innerHTML = '<p style="color:#a99ec7;">No approved contributions yet.</p>';
        return;
    }

    const escapeTxt = (txt) => (txt || '').toString().replace(/[&<>"']/g, m => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[m]));

    const grouped = {};
    cachedModalContributions.forEach(c => {
        const gKey = c.gameId || 'general';
        if (!grouped[gKey]) {
            grouped[gKey] = {
                gameId: gKey,
                name: c.gameName || gKey,
                icon: c.gameIcon || '/Assets/placeholder.webp',
                items: [],
                summedPts: 0,
                latestMs: 0
            };
        }
        const itemPts = Number(c.points) || 2;
        grouped[gKey].items.push({ ...c, points: itemPts });
        grouped[gKey].summedPts += itemPts;
        const itemMs = new Date(c.date).getTime() || 0;
        if (itemMs > grouped[gKey].latestMs) grouped[gKey].latestMs = itemMs;
    });

    const groupsArray = Object.values(grouped);
    groupsArray.forEach(g => {
        // Use the higher of stored gamePoints (which includes +1 game ratings) or the summed contribution weights
        const storedGamePts = Number(cachedModalGamePoints[g.gameId]) || 0;
        g.totalPts = Math.max(storedGamePts, g.summedPts);
        g.items.sort((a, b) => (new Date(b.date).getTime() || 0) - (new Date(a.date).getTime() || 0));
    });

    groupsArray.sort((a, b) => {
        if (sortMode === 'most') {
            const ptsDiff = b.totalPts - a.totalPts;
            if (ptsDiff !== 0) return ptsDiff;
        }
        return b.latestMs - a.latestMs;
    });

    container.innerHTML = groupsArray.map(group => `
        <div class="profile-game-group open">
            <div class="profile-game-header" onclick="this.parentElement.classList.toggle('open')">
                <div style="display:flex; align-items:center; gap:10px;">
                    <img src="${group.icon}" style="width:24px; height:24px; border-radius:6px; object-fit:cover; border: 1px solid rgba(157, 142, 199, 0.4);">
                    <strong style="color: #f4f0ff;">${escapeTxt(group.name)} <span style="color: #7bc996;">(+${group.totalPts} pts)</span></strong>
                </div>
                <span class="toggle-arrow" style="font-size:0.8em; color:#a99ec7;">▼</span>
            </div>
            <div class="profile-game-items">
                ${group.items.map(c => {
                    const tabMap = { 'Guide': 'guides', 'Asset': 'assets', 'Community': 'communities', 'Mod': 'mods', 'Coupon': 'overview', 'Game': 'overview' };
                    const tab = tabMap[c.category] || 'overview';
                    const link = c.gameId ? `/games/${c.gameId}?tab=${tab}` : '/';
                    return `
                        <a href="${link}" class="floral-mail-card" style="display:block; text-decoration:none; color:white; padding: 10px 14px; margin-bottom: 8px;">
                            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                                <div style="font-weight:bold; color:#d0c2f7; font-size:1.05em;">${escapeTxt(c.target)}</div>
                                <span style="font-size:0.75em; color:#a99ec7;">${new Date(c.date).toLocaleDateString()}</span>
                            </div>
                            <div style="font-size:0.8em; color:#a99ec7; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                                <strong style="color:#f6c85f; background:rgba(246, 200, 95, 0.12); padding:2px 8px; border-radius:8px 2px 8px 2px; border:1px solid rgba(246, 200, 95, 0.35);">${c.action ? c.action.toUpperCase() : 'EDIT'}</strong> 
                                <span>in ${c.category}</span>
                                <span style="margin-left:auto; color:#7bc996; font-weight:bold;">+${c.points} pts</span>
                            </div>
                            ${c.commitMessage ? `<div style="font-size:0.85em; color:#e5dcff; border-left:2px solid #9d8ec7; padding-left:8px; margin-top:8px; font-style: italic;">${escapeTxt(c.commitMessage)}</div>` : ''}
                        </a>
                    `;
                }).join('')}
            </div>
        </div>
    `).join('');
}

async function openUserProfileModal(discordId, username = null) {
    const query = discordId || username;
    if (!query) return;
    
    document.getElementById('userProfileModal').classList.add('active');
    const container = document.getElementById('upContributions');
    const viewProfileBtn = document.getElementById('upViewProfileBtn');
    container.innerHTML = '<p style="color:#a99ec7;">Loading profile...</p>';
    if (viewProfileBtn) viewProfileBtn.style.display = 'none';
    
    try {
        const res = await fetch(`/api/profile/${encodeURIComponent(query)}`);
        if (!res.ok) {
            // all unknowns
            cachedModalContributions = [];
            cachedModalGamePoints = {};
            container.innerHTML = '<p style="color:#d96b98;">User not found or is an external author.</p>';
            document.getElementById('upUsername').textContent = username || 'Unknown User';
            document.getElementById('upAvatar').src = '/Assets/placeholder_pfp.webp'
            document.getElementById('upPoints').innerHTML = '<span style="color:#7bc996; font-weight:bold;">0 pts</span>';
            window.applyAvatarRankOverlay('upAvatar', null, 'modal');
            return;
        }
        
        const data = await res.json();
        document.getElementById('upUsername').textContent = data.username;
        document.getElementById('upAvatar').src = window.getUserAvatarUrl(data);
        window.applyAvatarRankOverlay('upAvatar', data.rank, 'modal');

        const rankClass = (data.rank && data.rank <= 3) ? `rank-${data.rank}` : '';
        const rankBadgeHtml = data.rank ? `<span class="lb-rank-badge">#${data.rank}</span>` : '';
        document.getElementById('upPoints').innerHTML = `
            <div class="lb-row ${rankClass}" style="background:none; border:none; padding:0; margin:0; display:inline-flex; align-items:center; gap:8px;">
                ${rankBadgeHtml}
                <span style="color: #7bc996; font-weight: bold; font-size: 1.05em;">${data.totalPoints}pts</span>
            </div>
        `;

        if (viewProfileBtn) {
            viewProfileBtn.href = `/profile/${encodeURIComponent(data.discordId || data.username)}`;
            viewProfileBtn.style.display = 'inline-flex';
        }
        
        cachedModalContributions = data.contributions || [];
        cachedModalGamePoints = data.gamePoints || {};
        renderModalContributions('recent');
    } catch (e) {
        container.innerHTML = '<p style="color:#d96b98;">Failed to load profile.</p>';
    }
}

function closeUserProfileModal() { document.getElementById('userProfileModal').classList.remove('active'); }

function openAccessibilityReportModal() {
    closeSettingsModal();
    if (!window.requireAuth('send a report to staff')) return;
    const subj = document.getElementById('mailSubject');
    if (subj && !subj.value) subj.value = 'Site / Accessibility Report';
    openComposeModal();
}

function saveSettings() {
    const showLb = document.getElementById('toggleLeaderboard')?.checked ?? true;
    const lbSide = document.getElementById('selectLbSide')?.value || 'right';
    const lowSpecMode = document.getElementById('toggleLowSpec')?.checked ?? false;
    const themeMode = document.getElementById('selectThemeMode')?.value || 'dark';
    const textScale = document.getElementById('selectTextScale')?.value || 'md';
    const dyslexicFont = document.getElementById('toggleDyslexicFont')?.checked ?? false;

    const settingsObj = { showLb, lbSide, lowSpecMode, themeMode, textScale, dyslexicFont };
    localStorage.setItem('nurture_settings', JSON.stringify(settingsObj));
    applySettings();
    window.syncUserPreferences({ settings: settingsObj });
}

function applySettings() {
    const raw = localStorage.getItem('nurture_settings');
    const parsed = raw ? JSON.parse(raw) : {};
    const {
        showLb,
        lbSide,
        lowSpecMode,
        themeMode,
        textScale,
        dyslexicFont
    } = window.getNurtureSettings();
    
    const lbEl = document.getElementById('leaderboardSidebar');
    const railEl = document.getElementById('rightRailColumn') || lbEl;
    const spacerEl = document.getElementById('lbSpacer');
    const subNavEl = document.getElementById('subNavSidebar');
    
    if (lbEl) {
        railEl.style.opacity = showLb ? '1' : '0';
        railEl.style.pointerEvents = showLb ? 'auto' : 'none';
        
        if (spacerEl) {
            spacerEl.style.opacity = showLb ? '1' : '0';
            spacerEl.style.pointerEvents = showLb ? 'auto' : 'none';
        }

        if (lbSide === 'left') {
            railEl.style.order = '-1';
            if (spacerEl) spacerEl.style.order = '1';
            if (subNavEl) subNavEl.style.order = '1';
        } else {
            railEl.style.order = '1';
            if (spacerEl) spacerEl.style.order = '-1';
            if (subNavEl) subNavEl.style.order = '-1';
        }
    }

    // Apply Theme (Dark / Light / High Contrast), Dyslexic Font, and Text Scale
    document.body.classList.toggle('theme-light', themeMode === 'light');
    document.body.classList.toggle('theme-contrast', themeMode === 'contrast');
    document.body.classList.toggle('font-dyslexic', Boolean(dyslexicFont));
    document.documentElement.setAttribute('data-text-scale', textScale || 'md');

    // Apply Low-Spec Mode globally
    document.body.classList.toggle('low-spec-mode', Boolean(lowSpecMode));
    if (!lowSpecMode) {
        window.initBotanicalBackground();
    }
    if (typeof gsap !== 'undefined') {
        if (lowSpecMode) gsap.globalTimeline.pause();
        else if (document.querySelectorAll('.modal-overlay.active').length === 0) gsap.globalTimeline.play();
    }

    const toggle = document.getElementById('toggleLeaderboard');
    const select = document.getElementById('selectLbSide');
    const lowSpecToggle = document.getElementById('toggleLowSpec');
    const themeSelect = document.getElementById('selectThemeMode');
    const scaleSelect = document.getElementById('selectTextScale');
    const dyslexicToggle = document.getElementById('toggleDyslexicFont');

    if (toggle) toggle.checked = showLb;
    if (select) select.value = lbSide;
    if (lowSpecToggle) lowSpecToggle.checked = Boolean(lowSpecMode);
    if (themeSelect) themeSelect.value = themeMode;
    if (scaleSelect) scaleSelect.value = textScale;
    if (dyslexicToggle) dyslexicToggle.checked = Boolean(dyslexicFont);

    window.dispatchEvent(new CustomEvent('nurtureSettingsChanged', {
        detail: { showLb, lbSide, lowSpecMode, themeMode, textScale, dyslexicFont }
    }));
}


// COMPLETE KEYBOARD NAVIGATION & SCREEN-READER ENGINE
(function() {
    let lastFocusedBeforeModal = null;

    function enhanceKeyboardElements(root = document) {
        const interactiveSelectors = [
            '.star-btn',
            '.info-icon',
            '.item-fav-pill',
            '.item-edit-zone',
            '.user-profile-badge',
            '.changelog-header-bar',
            '.profile-game-header',
            '.story-master-banner',
            '.sm-giant-tome',
            '.sm-chapter-cover',
            '.sm-lore-node',
            '.lb-row',
            '.grid-item:not(a)'
        ].join(',');

        root.querySelectorAll(interactiveSelectors).forEach(el => {
            if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
            if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        // 1. Inject "Skip to Main Content" link at the very top of <body>
        const mainTarget = document.getElementById('gameGrid') ||
                           document.getElementById('dynamicContent') ||
                           document.querySelector('.profile-page-wrap') ||
                           document.getElementById('mainWrapper');
        if (mainTarget && !document.querySelector('.skip-to-content-link')) {
            if (!mainTarget.id) mainTarget.id = 'mainContent Landmark';
            mainTarget.setAttribute('role', 'main');
            const skipLink = document.createElement('a');
            skipLink.href = `#${mainTarget.id}`;
            skipLink.className = 'skip-to-content-link';
            skipLink.textContent = 'Skip to main content';
            skipLink.onclick = (e) => {
                e.preventDefault();
                mainTarget.setAttribute('tabindex', '-1');
                mainTarget.focus();
            };
            document.body.prepend(skipLink);
        }

        enhanceKeyboardElements();

        // Automatically make dynamically rendered cards/buttons keyboard-focusable
        const domObserver = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.type === 'childList' && m.addedNodes.length > 0) {
                    enhanceKeyboardElements();
                    break;
                }
                if (m.type === 'attributes' && m.target.classList?.contains('modal-overlay')) {
                    if (m.target.classList.contains('active')) {
                        lastFocusedBeforeModal = document.activeElement;
                        const firstFocusable = m.target.querySelector('input:not([type="hidden"]), textarea, select, button:not(.modal-close), a[href], .modal-close');
                        if (firstFocusable) setTimeout(() => firstFocusable.focus(), 30);
                    } else if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
                        lastFocusedBeforeModal.focus();
                        lastFocusedBeforeModal = null;
                    }
                }
            }
        });
        domObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    });

    document.addEventListener('keydown', (e) => {
        const active = document.activeElement;
        const isTyping = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);

        // 1. Press '/' anywhere outside an input to jump straight to Search
        if (e.key === '/' && !isTyping && !e.ctrlKey && !e.metaKey) {
            const searchBox = document.getElementById('searchInput') || document.querySelector('.onepage-jump-bar input');
            if (searchBox) {
                e.preventDefault();
                searchBox.focus();
                return;
            }
        }

        // 2. Trap Tab / Shift+Tab inside any active modal
        const openModal = document.querySelector('.modal-overlay.active');
        if (e.key === 'Tab' && openModal) {
            const focusables = Array.from(openModal.querySelectorAll(
                'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )).filter(el => el.offsetParent !== null);

            if (focusables.length > 0) {
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                if (e.shiftKey && active === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && active === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
            return;
        }

        // 3. Activate any focused [role="button"] element with Enter or Space
        if ((e.key === 'Enter' || e.key === ' ') && !isTyping && active) {
            const tag = active.tagName;
            if (tag !== 'BUTTON' && tag !== 'A' && active.getAttribute('role') === 'button') {
                e.preventDefault();
                active.click();
                return;
            }
        }

        // 4. Arrow-Key Navigation across Game Grid Cards & Subpage Resource Cards
        if (!isTyping && ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key) && active) {
            const card = active.closest('.grid-item, .item-card, .sub-nav a, .sm-chapter-cover, .sm-lore-node');
            if (!card) return;

            let selector = '.grid-item';
            if (card.classList.contains('item-card')) selector = '.item-card';
            else if (card.matches('.sub-nav a')) selector = '.sub-nav a';
            else if (card.classList.contains('sm-chapter-cover')) selector = '.sm-chapter-cover';
            else if (card.classList.contains('sm-lore-node')) selector = '.sm-lore-node';

            const cards = Array.from(document.querySelectorAll(selector)).filter(el => el.offsetParent !== null);
            const idx = cards.indexOf(card);
            if (idx === -1) return;

            e.preventDefault();
            let nextIdx = idx;
            if (e.key === 'ArrowRight') nextIdx = Math.min(cards.length - 1, idx + 1);
            else if (e.key === 'ArrowLeft') nextIdx = Math.max(0, idx - 1);
            else if (e.key === 'ArrowDown') {
                const step = selector === '.grid-item' && window.innerWidth > 768 ? 5 : (selector === '.grid-item' ? 2 : 1);
                nextIdx = Math.min(cards.length - 1, idx + step);
            } else if (e.key === 'ArrowUp') {
                const step = selector === '.grid-item' && window.innerWidth > 768 ? 5 : (selector === '.grid-item' ? 2 : 1);
                nextIdx = Math.max(0, idx - step);
            }

            if (cards[nextIdx]) cards[nextIdx].focus();
        }
    });
})();

// // --- Real-Time Live Stream Client (No 15s Polling or Micro-Refreshes) ---
// document.addEventListener('DOMContentLoaded', () => {
//     if (typeof EventSource === 'undefined') return;

//     let es;
//     function connectLiveStream() {
//         es = new EventSource('/api/stream');
//         es.onmessage = (event) => {
//             try {
//                 const data = JSON.parse(event.data);
//                 if (!data || data.type === 'connected') return;

//                 if (data.type === 'mail_updated' || data.type === 'game_updated') {
//                     const cachedUserRaw = localStorage.getItem('nurture_user_session');
//                     if (cachedUserRaw) fetchUnreadMailCount();
//                 }

//                 window.dispatchEvent(new CustomEvent('nurtureLiveUpdate', { detail: data }));
//             } catch (e) {}
//         };
//         es.onerror = () => {
//             es.close();
//             setTimeout(connectLiveStream, 5000);
//         };
//     }

//     connectLiveStream();
// });

// --- 30-Second Unfocused Tab Auto-Unloader (Zero Background CPU, RAM, or Server Usage) ---
(function() {
    const UNLOAD_DELAY_MS = 30000; // 30 seconds
    let unloadTimer = null;
    let isTabUnloaded = false;
    let detachedNodes = [];

    function unloadInactiveTab() {
        if (isTabUnloaded || document.visibilityState === 'visible') return;
        isTabUnloaded = true;

        // 1. Freeze GSAP animations and hide background layer
        if (typeof gsap !== 'undefined') gsap.globalTimeline.pause();
        const bgLayer = document.querySelector('.floral-bg-layer');
        if (bgLayer) bgLayer.style.display = 'none';

        // 2. Unload all iframes (YouTube embeds, Profile Canvas embeds) to free browser memory
        document.querySelectorAll('iframe').forEach(iframe => {
            if (iframe.src && iframe.src !== 'about:blank') {
                iframe.setAttribute('data-unloaded-src', iframe.src);
                iframe.src = 'about:blank';
            }
        });

        // 3. Detach heavy page containers from the live DOM tree
        const targets = document.querySelectorAll('.main-wrapper, .game-layout, .profile-page-wrap');
        detachedNodes = [];
        targets.forEach((el, idx) => {
            const placeholder = document.createElement('div');
            placeholder.id = `nurture_sleep_placeholder_${idx}`;
            placeholder.style.cssText = 'text-align:center; padding:80px 20px; color:#a99ec7; font-size:1.1em;';
            placeholder.textContent = 'Tab sleeping to save memory — focus tab to resume...';
            el.parentNode.replaceChild(placeholder, el);
            detachedNodes.push({ placeholder, el });
        });
    }

    function restoreFocusedTab() {
        if (unloadTimer) {
            clearTimeout(unloadTimer);
            unloadTimer = null;
        }
        if (!isTabUnloaded) return;
        isTabUnloaded = false;

        // 1. Re-attach the detached DOM containers in <1ms without any network requests
        detachedNodes.forEach(({ placeholder, el }) => {
            if (placeholder && placeholder.parentNode) {
                placeholder.parentNode.replaceChild(el, placeholder);
            }
        });
        detachedNodes = [];

        // 2. Restore any unloaded iframes that are currently visible
        document.querySelectorAll('iframe[data-unloaded-src]').forEach(iframe => {
            const savedSrc = iframe.getAttribute('data-unloaded-src');
            const parentModal = iframe.closest('.modal-overlay');
            if (!parentModal || parentModal.classList.contains('active')) {
                iframe.src = savedSrc;
            }
            iframe.removeAttribute('data-unloaded-src');
        });

        // 3. Resume background animations unless Low-Spec Mode is enabled
        const isLowSpec = document.body.classList.contains('low-spec-mode');
        const bgLayer = document.querySelector('.floral-bg-layer');
        if (bgLayer && !isLowSpec) bgLayer.style.display = 'block';
        if (typeof gsap !== 'undefined' && !isLowSpec && document.querySelectorAll('.modal-overlay.active').length === 0) {
            gsap.globalTimeline.play();
        }
    }

    function scheduleTabCheck() {
        if (document.visibilityState === 'hidden') {
            if (!unloadTimer && !isTabUnloaded) {
                unloadTimer = setTimeout(unloadInactiveTab, UNLOAD_DELAY_MS);
            }
        } else {
            restoreFocusedTab();
        }
    }

    document.addEventListener('visibilitychange', scheduleTabCheck);
    window.addEventListener('blur', () => {
        if (document.visibilityState === 'hidden') scheduleTabCheck();
    });
    window.addEventListener('focus', restoreFocusedTab);

})();

// ============================================================================
// 🧭 FIRST-VISIT COOKIE TUTORIAL (BRIEF, INFORMAL & SIMPLE)
// ============================================================================
(function() {
    const TOUR_COOKIE = 'nurture_tour_done';
    let tourStepIdx = 0;
    let activeTourSteps = [];
    let currentHighlightEl = null;

    function hasSeenTour() {
        return document.cookie.split(';').some(c => c.trim().startsWith(`${TOUR_COOKIE}=1`)) ||
               localStorage.getItem(TOUR_COOKIE) === '1';
    }

    function markTourDone() {
        document.cookie = `${TOUR_COOKIE}=1; max-age=31536000; path=/; SameSite=Lax`;
        try { localStorage.setItem(TOUR_COOKIE, '1'); } catch (e) {}
    }

    function ensureTourDom() {
        if (document.getElementById('nurtureTourCard')) return;
        const backdrop = document.createElement('div');
        backdrop.id = 'nurtureTourBackdrop';
        backdrop.className = 'nurture-tour-backdrop';
        backdrop.onclick = () => window.endNurtureTour();

        const card = document.createElement('div');
        card.id = 'nurtureTourCard';
        card.className = 'nurture-tour-card';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.innerHTML = `
            <div class="nurture-tour-top">
                <span class="nurture-tour-step-pill" id="nurtureTourStepPill">1 / 4</span>
                <button type="button" class="nurture-tour-skip" onclick="window.endNurtureTour()">Skip</button>
            </div>
            <h3 class="nurture-tour-title" id="nurtureTourTitle"></h3>
            <p class="nurture-tour-body" id="nurtureTourBody"></p>
            <div class="nurture-tour-actions">
                <button type="button" id="nurtureTourBackBtn" class="btn-floral" style="min-height:34px; padding:6px 12px; font-size:0.8em;" onclick="window.stepNurtureTour(-1)">Back</button>
                <button type="button" id="nurtureTourNextBtn" class="btn-floral pollen" style="min-height:34px; padding:6px 16px; font-size:0.82em; margin-left:auto;" onclick="window.stepNurtureTour(1)">Next →</button>
            </div>
        `;
        document.body.appendChild(backdrop);
        document.body.appendChild(card);
    }

    function buildStepsForCurrentPage() {
        const isMobile = window.innerWidth <= 768;

        // Home Page Steps
        if (document.getElementById('gameGrid')) {
            return [
                {
                    selector: '.search-filter-bar',
                    title: 'Hey, welcome to Nurture!',
                    body: 'Use the search bar or hit Filters to narrow games down by PC, Mobile, genre, or rating.'
                },
                {
                    selector: '#gameGrid .grid-item',
                    title: 'Pick any game',
                    body: 'Tap a card for guides, codes, assets & mods. Hit ★ to pin favorites, or Info for videos & ratings.'
                },
                {
                    selector: isMobile ? '.mobile-trophy-btn' : '#leaderboardSidebar',
                    title: 'Help out & climb the board',
                    body: 'Sign in with Discord (also removes ads!) and suggest links or codes to earn points. Top 3 get custom avatar frames!'
                },
                {
                    selector: isMobile ? '#mobileMenuToggleBtn' : '.settings-button',
                    title: 'Make it yours',
                    body: 'Themes, text size, OpenDyslexic font, and Low-Spec mode are all inside Settings. Have fun!'
                }
            ];
        }

        // Game Hub Page Steps (if a new visitor enters straight via a shared game link)
        if (document.getElementById('tabMenu')) {
            return [
                {
                    selector: '#tabMenu',
                    title: 'Welcome to a Game Hub!',
                    body: 'Switch between Guides, Raw Assets, Communities, Lore, Mods, or see everything on All-In-One.'
                },
                {
                    selector: '#redeemStackWrapper',
                    title: 'Live Redeem Codes',
                    body: 'Grab active codes in 1 click or jump straight to the official redemption page.'
                },
                {
                    selector: isMobile ? '#mobileMenuToggleBtn' : '.settings-button',
                    title: 'Customize your view',
                    body: 'Pop open Settings anytime for Light/High-Contrast mode, text scaling, or to replay this tour.'
                }
            ];
        }

        return [];
    }

    function clearHighlight() {
        if (currentHighlightEl) {
            currentHighlightEl.classList.remove('tour-highlight-target');
            currentHighlightEl = null;
        }
    }

    function positionTourCard(targetEl) {
        const card = document.getElementById('nurtureTourCard');
        if (!card) return;

        // Center cleanly on small screens or if no target element is visible
        if (!targetEl || window.innerWidth <= 768 || targetEl.offsetParent === null) {
            card.style.left = '50%';
            card.style.top = '50%';
            card.style.transform = 'translate(-50%, -50%)';
            return;
        }

        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const rect = targetEl.getBoundingClientRect();
        const cardW = Math.min(340, window.innerWidth - 28);
        const cardH = card.offsetHeight || 190;
        const margin = 14;

        let top = rect.bottom + margin;
        if (top + cardH > window.innerHeight - margin) {
            top = Math.max(margin, rect.top - cardH - margin);
        }
        let left = rect.left + (rect.width / 2) - (cardW / 2);
        left = Math.max(margin, Math.min(window.innerWidth - cardW - margin, left));

        card.style.transform = 'none';
        card.style.top = `${Math.round(top)}px`;
        card.style.left = `${Math.round(left)}px`;
    }

    function renderTourStep() {
        const step = activeTourSteps[tourStepIdx];
        if (!step) return window.endNurtureTour();

        clearHighlight();
        const targetEl = step.selector ? document.querySelector(step.selector) : null;
        if (targetEl && targetEl.offsetParent !== null) {
            targetEl.classList.add('tour-highlight-target');
            currentHighlightEl = targetEl;
        }

        document.getElementById('nurtureTourStepPill').textContent = `${tourStepIdx + 1} / ${activeTourSteps.length}`;
        document.getElementById('nurtureTourTitle').textContent = step.title;
        document.getElementById('nurtureTourBody').textContent = step.body;

        const backBtn = document.getElementById('nurtureTourBackBtn');
        const nextBtn = document.getElementById('nurtureTourNextBtn');
        if (backBtn) backBtn.style.visibility = tourStepIdx === 0 ? 'hidden' : 'visible';
        if (nextBtn) nextBtn.textContent = tourStepIdx === activeTourSteps.length - 1 ? 'Got it!' : 'Next →';

        document.getElementById('nurtureTourBackdrop').classList.add('active');
        document.getElementById('nurtureTourCard').classList.add('active');
        positionTourCard(targetEl);
    }

    window.startNurtureTour = function(force = false) {
        if (!force && hasSeenTour()) return;
        activeTourSteps = buildStepsForCurrentPage();
        if (activeTourSteps.length === 0) return;

        ensureTourDom();
        tourStepIdx = 0;
        renderTourStep();
    };

    window.stepNurtureTour = function(delta) {
        const next = tourStepIdx + delta;
        if (next < 0) return;
        if (next >= activeTourSteps.length) {
            window.endNurtureTour();
            return;
        }
        tourStepIdx = next;
        renderTourStep();
    };

    window.endNurtureTour = function() {
        clearHighlight();
        markTourDone();
        document.getElementById('nurtureTourBackdrop')?.classList.remove('active');
        document.getElementById('nurtureTourCard')?.classList.remove('active');
    };

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && document.getElementById('nurtureTourCard')?.classList.contains('active')) {
            window.endNurtureTour();
        }
    });

    document.addEventListener('DOMContentLoaded', () => {
        if (!hasSeenTour()) {
            // Brief delay so the game grid & header finish rendering before spotlighting
            setTimeout(() => window.startNurtureTour(false), 850);
        }
    });
})();