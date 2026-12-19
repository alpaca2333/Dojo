package com.dojo.game;

import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.Display;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.View;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.google.androidgamesdk.GameActivity;

public class MainActivity extends GameActivity {
    private static final String TAG = "DojoActivity";
    private float preferredRefreshRateHz = 120.0f;

    static {
        // Explicit load order guarantees libc++_shared and libv8android symbols are
        // resolved before libdojo_player links against them.
        System.loadLibrary("c++_shared");
        System.loadLibrary("v8android");
        System.loadLibrary("dojo_player");
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }
        requestHighestRefreshRate();
        hideSystemBars();
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        super.surfaceCreated(holder);
        applySurfaceFrameRate(holder);
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        super.surfaceChanged(holder, format, width, height);
        applySurfaceFrameRate(holder);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            requestHighestRefreshRate();
            hideSystemBars();
        }
    }

    @SuppressWarnings("deprecation")
    private void requestHighestRefreshRate() {
        try {
            Display display = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
                    ? getDisplay()
                    : getWindowManager().getDefaultDisplay();
            if (display == null) {
                display = getWindowManager().getDefaultDisplay();
            }
            if (display == null) return;

            Display.Mode current = display.getMode();
            Display.Mode[] modes = display.getSupportedModes();
            Display.Mode best = current;
            if (modes != null && current != null) {
                for (Display.Mode m : modes) {
                    if (m.getPhysicalWidth() == current.getPhysicalWidth()
                            && m.getPhysicalHeight() == current.getPhysicalHeight()
                            && m.getRefreshRate() > best.getRefreshRate()) {
                        best = m;
                    }
                }
            }
            if (best != null) {
                preferredRefreshRateHz = best.getRefreshRate();
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.preferredDisplayModeId = best.getModeId();
                lp.preferredRefreshRate = best.getRefreshRate();
                getWindow().setAttributes(lp);
                Log.i(TAG, "Requested display mode " + best.getPhysicalWidth() + "x"
                        + best.getPhysicalHeight() + " @ " + best.getRefreshRate() + "Hz");
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed requesting high refresh rate: " + t.getMessage());
        }
    }

    private void applySurfaceFrameRate(SurfaceHolder holder) {
        if (holder == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        try {
            Surface surface = holder.getSurface();
            if (surface != null && surface.isValid()) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    surface.setFrameRate(
                            preferredRefreshRateHz,
                            Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE,
                            Surface.CHANGE_FRAME_RATE_ALWAYS);
                } else {
                    surface.setFrameRate(
                            preferredRefreshRateHz,
                            Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed setting surface frame rate: " + t.getMessage());
        }
    }

    private void hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        View decorView = getWindow().getDecorView();
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), decorView);
        if (controller != null) {
            controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        }
    }
}
