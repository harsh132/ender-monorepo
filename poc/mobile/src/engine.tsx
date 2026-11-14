import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import WebView from 'react-native-webview';

// react-native-webview 14 declares `WebView<P = undefined>`, whose props are then `never`: `object` gives the props as 13.x typed them.
import { createEngineChannel } from '@ender/sdk';

import { ENGINE_HTML } from './engine-html.generated';
import { NOX_BUNDLE } from './nox-bundle.generated';
import { WAKU_BUNDLE } from './waku-bundle.generated';

let webview: WebView<object> | null = null;

/**
 * The SDK's engine port on mobile: the engine host in a hidden WebView. Hermes has no WebAssembly.
 * A restart (at each lock, and after a reset) mounts a new WebView: a new document, with nothing of
 * the old one in memory. The number of the current document lives here, outside React, so that a
 * restart while `EngineHost` is not mounted is not lost.
 */
let currentDoc = 0;
let showDoc: ((doc: number) => void) | null = null;
export const channel = createEngineChannel(
  (json) => webview?.postMessage(json),
  (doc) => {
    currentDoc = doc;
    showDoc?.(doc);
  },
);

/**
 * The hidden WebView. Its lockdown is Ender's (`engine-webview/host.tsx`): no navigation, no file
 * access, no windows. It gives back three things that the engine needs: a real origin
 * (`baseUrl`, for `crypto.subtle` and a durable IndexedDB), network (the document's CSP allows
 * `connect-src https:`) and persistence.
 */
export const EngineHost = () => {
  // A new WebView for each engine document (a new key): its messages carry its number, and the old
  // one's are dropped. A reload of the same view would keep its listener.
  const [doc, setDoc] = useState(currentDoc);
  useEffect(() => {
    showDoc = setDoc;
    // A restart between the render and this effect.
    setDoc(currentDoc);
    return () => {
      showDoc = null;
    };
  }, []);
  return (
  <View style={styles.offscreen} pointerEvents="none">
    <WebView<object>
      key={doc}
      ref={(w) => {
        webview = w;
      }}
      source={{ html: ENGINE_HTML, baseUrl: 'http://localhost/' }}
      onMessage={(e) => channel.receive(e.nativeEvent.data, doc)}
      // The Nox worker's code and RAILGUN's broadcaster client, after the load: the document cannot hold them (see the engine build).
      onLoadEnd={() => {
        webview?.postMessage(JSON.stringify({ noxBundle: NOX_BUNDLE }));
        webview?.postMessage(JSON.stringify({ wakuBundle: WAKU_BUNDLE }));
      }}
      originWhitelist={[]}
      onShouldStartLoadWithRequest={() => false}
      javaScriptEnabled
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      domStorageEnabled
      thirdPartyCookiesEnabled={false}
      sharedCookiesEnabled={false}
      cacheEnabled
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      webviewDebuggingEnabled={__DEV__}
      // The renderer is a separate process and can be killed for memory.
      // An old view's death after a restart must not close the channel for the new one.
      onRenderProcessGone={() => channel.close('engine renderer process gone', doc)}
      style={styles.webview}
    />
  </View>
  );
};

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', width: 0, height: 0, opacity: 0, overflow: 'hidden' },
  webview: { width: 0, height: 0, backgroundColor: 'transparent' },
});
