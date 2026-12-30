package com.local.besides

import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var webView: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Android back: let the web app close overlays / return to chat first;
    // only move the task to the background when the app reports it did not
    // handle the press.
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val view = webView
          if (view == null) {
            moveTaskToBack(true)
            return
          }
          view.evaluateJavascript(
            "(function(){try{return !!(window.__besidesHandleBack && window.__besidesHandleBack())}catch(e){return false}})()"
          ) { result ->
            if (result != "true") {
              moveTaskToBack(true)
            }
          }
        }
      }
    )
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    // Our controls use fixed pixel heights; keep WebView from scaling text
    // with the system font-size setting (font sizes are set in CSS instead).
    webView.settings.textZoom = 100
    // Android WebView reports env(safe-area-inset-*) as 0 even with
    // viewport-fit=cover and ignores its own View padding for web content, so
    // pad its parent container instead. Edge-to-edge also disables
    // adjustResize: the keyboard arrives as an IME inset here.
    webView.post {
      val parent = webView.parent as? ViewGroup ?: return@post
      ViewCompat.setOnApplyWindowInsetsListener(parent) { view: View, insets: WindowInsetsCompat ->
        val bars = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
        view.setPadding(
          bars.left,
          bars.top,
          bars.right,
          maxOf(bars.bottom, ime.bottom)
        )
        insets
      }
      ViewCompat.requestApplyInsets(parent)
    }
  }
}
