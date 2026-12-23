// Tiny DOM helpers. Text is always set as text, never parsed as HTML.
export const $ = (selector, root = document) => root.querySelector(selector);

/** el('button', { class: 'x', onclick: fn }, 'label', childNode) */
export function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === null || value === false) continue;
		if (key === 'class') node.className = value;
		else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
		else if (key === 'dataset') Object.assign(node.dataset, value);
		else if (key in node && typeof value !== 'string') node[key] = value;
		else node.setAttribute(key, value === true ? '' : value);
	}
	node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
	return node;
}

let openMenu = null;

export function closeMenu() {
	if (!openMenu) return;
	openMenu.panel.remove();
	openMenu.button.setAttribute('aria-expanded', 'false');
	openMenu = null;
}

/** Attach a drop-down to a button; `build` returns the content on every opening. */
export function attachMenu(button, build) {
	button.setAttribute('aria-haspopup', 'true');
	button.setAttribute('aria-expanded', 'false');
	const show = () => {
		closeMenu();
		const panel = el('div', { class: 'menu' }, build(refresh));
		document.body.append(panel);
		const anchor = button.getBoundingClientRect();
		const left = Math.max(8, Math.min(anchor.left, innerWidth - panel.offsetWidth - 8));
		panel.style.left = `${left}px`;
		panel.style.top = `${anchor.bottom + 4}px`;
		panel.style.maxHeight = `${innerHeight - anchor.bottom - 16}px`;
		button.setAttribute('aria-expanded', 'true');
		openMenu = { button, panel };
	};
	const refresh = () => { if (openMenu?.button === button) show(); };
	button.addEventListener('click', () => (openMenu?.button === button ? closeMenu() : show()));
}

addEventListener('pointerdown', (e) => {
	if (openMenu && !openMenu.panel.contains(e.target) && !openMenu.button.contains(e.target)) closeMenu();
}, true);
addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
addEventListener('resize', closeMenu);

export function menuItem(label, action, { hint, checked, disabled } = {}) {
	return el(
		'button',
		{
			class: 'menu-item', type: 'button', disabled,
			role: checked === undefined ? undefined : 'menuitemcheckbox',
			'aria-checked': checked === undefined ? undefined : String(checked),
			onclick: () => { closeMenu(); action(); },
		},
		el('span', { class: 'menu-label' }, label),
		hint ? el('span', { class: 'menu-hint' }, hint) : null,
	);
}

export const menuTitle = (text) => el('div', { class: 'menu-title' }, text);

/** Short message at the bottom; errors stay until dismissed. */
export function toast(text, { level = 'info', action } = {}) {
	const host = $('#toasts');
	const node = el('div', { class: `toast ${level}`, role: level === 'error' ? 'alert' : 'status' }, el('span', {}, text));
	const dismiss = () => node.remove();
	if (action) node.append(el('button', { type: 'button', onclick: () => { dismiss(); action.run(); } }, action.label));
	node.append(el('button', { type: 'button', class: 'dismiss', 'aria-label': 'Dismiss', onclick: dismiss }, '×'));
	while (host.children.length > 3) host.firstChild.remove();
	host.append(node);
	if (level !== 'error' && !action?.sticky) setTimeout(dismiss, level === 'warning' ? 9000 : 5000);
	return dismiss;
}

/** Modal dialog; resolves with the value of the pressed button or null. */
export function dialog(title, content, buttons = [{ label: 'Close', value: null }]) {
	return new Promise((resolve) => {
		let result = null;
		const node = el(
			'dialog', { class: 'dialog' },
			el('h2', {}, title),
			el('div', { class: 'dialog-body' }, content),
			el('div', { class: 'dialog-buttons' }, buttons.map((b) =>
				el('button', { type: 'button', class: b.primary ? 'primary' : '', onclick: () => { result = b.value; node.close(); } }, b.label))),
		);
		node.addEventListener('close', () => { node.remove(); resolve(result); });
		(document.fullscreenElement ?? document.body).append(node);
		node.showModal();
	});
}
