import { StyleSheet, View } from 'react-native';
import WebView from 'react-native-webview';
import { createEngineChannel } from '@ender/sdk';

import { ENGINE_HTML } from './engine-html.generated';

let webview: WebView | null = null;

/** The SDK's engine port on mobile: the engine host in a hidden WebView. Hermes has no WebAssembly. */
export const channel = createEngineChannel((json) => webview?.postMessage(json));

/**
 * A new engine document, after a reset: RAILGUN cannot start again in the same one. The channel
 * closes first, so nothing waits on the old document; the new one sends `ready` again.
 */
export const restartEngine = (): void => {
  channel.close('The engine restarts.');
  webview?.reload();
};

/**
 * The hidden WebView. Its lockdown is Ender's (`engine-webview/host.tsx`): no navigation, no file
 * access, no windows. It gives back three things that the engine needs: a real origin
 * (`baseUrl`, for `crypto.subtle` and a durable IndexedDB), network (the document's CSP allows
 * `connect-src https:`) and persistence.
 */
export const EngineHost = () => (
  <View style={styles.offscreen} pointerEvents="none">
    <WebView
      ref={(w) => {
        webview = w;
      }}
      source={{ html: ENGINE_HTML, baseUrl: 'http://localhost/' }}
      onMessage={(e) => channel.receive(e.nativeEvent.data)}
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
      onRenderProcessGone={() => channel.close('engine renderer process gone')}
      style={styles.webview}
    />
  </View>
);

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', width: 0, height: 0, opacity: 0, overflow: 'hidden' },
  webview: { width: 0, height: 0, backgroundColor: 'transparent' },
});
