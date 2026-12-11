(function () {
	'use strict';

	document.addEventListener('click', function (e) {
		var copy = e.target.closest('.copy-btn');
		if (copy) {
			var input = copy.parentElement.querySelector('.copy-input');
			var text = (input && input.value) || '';
			var done = function () {
				var label = copy.textContent;
				copy.textContent = 'Copied!';
				setTimeout(function () { copy.textContent = label; }, 1500);
			};
			if (navigator.clipboard && window.isSecureContext) {
				navigator.clipboard.writeText(text).then(done);
			} else if (input) {
				input.select();
				document.execCommand('copy');
				done();
			}
			return;
		}

		var confirmEl = e.target.closest('.confirm');
		if (confirmEl && !window.confirm(confirmEl.getAttribute('data-confirm'))) {
			e.preventDefault();
		}
	});
})();
