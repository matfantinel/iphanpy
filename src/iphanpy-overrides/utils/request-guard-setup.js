import { plural } from '@lingui/core/macro';

import showToast from '../../utils/show-toast';

import { guardFetch } from './request-guard';

export function setupRequestGuard() {
  if (window.fetch.__iphanpyGuarded) return;
  window.fetch = guardFetch(window.fetch.bind(window), {
    onPause: (host, until) => {
      const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
      showToast({
        text: plural(minutes, {
          one: `${host} is limiting requests. It should work again in # minute.`,
          other: `${host} is limiting requests. It should work again in # minutes.`,
        }),
        duration: 10_000,
      });
    },
  });
  window.fetch.__iphanpyGuarded = true;
}
