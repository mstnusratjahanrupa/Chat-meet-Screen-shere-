/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-7d3ee283'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "pwa-maskable-512x512.png",
    "revision": "76b34f52b913332601c528c97098a1be"
  }, {
    "url": "pwa-512x512.png",
    "revision": "82d3abb271af3f14fc0672aca73f4f39"
  }, {
    "url": "pwa-192x192.png",
    "revision": "92da0efc89eefbba64d3d0de5018b5c3"
  }, {
    "url": "index.html",
    "revision": "2e4fbba11c0a03312b77d996ef388054"
  }, {
    "url": "icon.svg",
    "revision": "513bb77b86e179234f697d3fb960e28d"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "615e15f4334ba8a5db9b0187e453040e"
  }, {
    "url": "display/index.html",
    "revision": "ee9d49564e10d1c3914182fe75dbbd80"
  }, {
    "url": "assets/workbox-window.prod.es5-Bd17z0YL.js",
    "revision": null
  }, {
    "url": "assets/src-Ylu0bl5Q.css",
    "revision": null
  }, {
    "url": "assets/src-CMBc3Eu_.js",
    "revision": null
  }, {
    "url": "assets/main-QFLBKUhW.js",
    "revision": null
  }, {
    "url": "assets/display-nH5rwwsy.js",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "615e15f4334ba8a5db9b0187e453040e"
  }, {
    "url": "icon.svg",
    "revision": "513bb77b86e179234f697d3fb960e28d"
  }, {
    "url": "pwa-192x192.png",
    "revision": "92da0efc89eefbba64d3d0de5018b5c3"
  }, {
    "url": "pwa-512x512.png",
    "revision": "82d3abb271af3f14fc0672aca73f4f39"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "76b34f52b913332601c528c97098a1be"
  }, {
    "url": "manifest.webmanifest",
    "revision": "72048c81371c5fc5507d3683dd3c1496"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(/^https:\/\/fonts\.googleapis\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "google-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.gstatic\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "gstatic-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');

}));
