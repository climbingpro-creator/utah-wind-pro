using Toybox.WatchUi;
using Toybox.Graphics;
using Toybox.Application;
using Toybox.System;
using Toybox.Activity;
using Toybox.Communications;
using Toybox.Timer;
using Toybox.Lang;

//! Screen 6 — Emergency Location Sender
//!
//! Press SELECT to arm, then SELECT again to confirm and send.
//! Sends GPS coordinates to the UtahWindFinder backend which
//! can alert emergency contacts via SMS/email.
//!
//! NOT a replacement for a PLB or calling 911.
//! Requires phone Bluetooth + cell signal to work.
//!
//!   ╭──────────────────────────╮
//!   │    ⚠ SEND LOCATION      │
//!   │                          │
//!   │    HOLD SELECT           │  ← idle state
//!   │    to arm alert          │
//!   │                          │
//!   │  40.302° N  111.881° W  │
//!   │  GPS ready               │
//!   ╰──────────────────────────╯
//!
//!   After armed (3s countdown):
//!   ╭──────────────────────────╮
//!   │    🔴 SENDING IN 3...   │
//!   │                          │
//!   │    SELECT = SEND NOW     │
//!   │    BACK   = CANCEL       │
//!   ╰──────────────────────────╯

class EmergencyView extends WatchUi.View {

    hidden const API_URL = "https://liftforecast.com/api/emergency-location";
    hidden const REPEAT_MS = 60000;   // re-send every 60s while active
    hidden const REPLY_TIMEOUT_MS = 30000;

    // States
    hidden const ST_IDLE     = 0;
    hidden const ST_ARMED    = 1;  // counting down
    hidden const ST_SENDING  = 2;  // actively transmitting
    hidden const ST_SENT     = 3;  // latest reply: server accepted it
    hidden const ST_NOT_SENT = 4;  // latest attempt failed; still retrying

    hidden var _state as Lang.Number = 0;  // ST_IDLE
    hidden var _countdown = 3;
    hidden var _timer;
    hidden var _repeatTimer;
    hidden var _sendCount as Lang.Number = 0;
    hidden var _lastLat as Lang.Float = 0.0;
    hidden var _lastLon as Lang.Float = 0.0;
    hidden var _acceptedCount as Lang.Number = 0;
    hidden var _attemptId as Lang.Number = 0;  // never reused, unlike _sendCount
    hidden var _failReason as Lang.String = "";
    hidden var _hasFix as Lang.Boolean = false;
    hidden var _armRefused as Lang.Boolean = false;

    function initialize() {
        View.initialize();
        _timer = new Timer.Timer();
        _repeatTimer = new Timer.Timer();
    }

    function onLayout(dc) {
    }

    function onUpdate(dc) {
        var W = dc.getWidth();
        var H = dc.getHeight();
        var cx = W / 2;

        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        dc.clear();

        _readFix();

        if (_state == ST_IDLE) {
            _drawIdle(dc, W, H, cx);
        } else if (_state == ST_ARMED) {
            _drawArmed(dc, W, H, cx);
        } else if (_state == ST_SENDING) {
            _drawSending(dc, W, H, cx);
        } else if (_state == ST_SENT) {
            _drawSent(dc, W, H, cx);
        } else if (_state == ST_NOT_SENT) {
            _drawNotSent(dc, W, H, cx);
        }
    }

    //! Keeps the last valid position when the fix is lost.
    hidden function _readFix() as Void {
        _hasFix = false;
        var info = Activity.getActivityInfo();
        var location = info != null ? info.currentLocation : null;
        if (location != null && EmergencyStatus.isValidFix(info.currentLocationAccuracy)) {
            var deg = location.toDegrees();
            _lastLat = deg[0].toFloat();
            _lastLon = deg[1].toFloat();
            _hasFix = true;
        }
    }

    //! Why the alert can't be armed right now, or null when it can.
    hidden function _blockReason() as Lang.String or Null {
        var ds = System.getDeviceSettings();
        if (ds == null || !ds.phoneConnected) { return "No phone connection"; }
        if (!_hasFix) { return "No GPS fix"; }
        return null;
    }

    //! Draws the failure headline in the largest font that fits a round screen.
    hidden function _drawNotSentHeadline(dc as Graphics.Dc, y as Lang.Number) as Void {
        var text = "NOT SENT - CALL 911";
        var fonts = [Graphics.FONT_MEDIUM, Graphics.FONT_SMALL, Graphics.FONT_TINY] as Lang.Array<Graphics.FontDefinition>;
        var font = Graphics.FONT_XTINY;
        for (var i = 0; i < fonts.size(); i++) {
            if (dc.getTextWidthInPixels(text, fonts[i]) <= dc.getWidth() * 88 / 100) {
                font = fonts[i];
                break;
            }
        }
        dc.setColor(Graphics.COLOR_RED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(dc.getWidth() / 2, y, font, text, Graphics.TEXT_JUSTIFY_CENTER);
    }

    hidden function _drawIdle(dc as Graphics.Dc, W as Lang.Number, H as Lang.Number, cx as Lang.Number) as Void {
        // Warning header
        dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 8 / 100, Graphics.FONT_SMALL,
            "SEND LOCATION", Graphics.TEXT_JUSTIFY_CENTER);

        var blocked = _blockReason();
        if (blocked == null) {
            _armRefused = false;
        } else if (_armRefused) {
            _drawNotSentHeadline(dc, H * 32 / 100);
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 50 / 100, Graphics.FONT_XTINY,
                blocked, Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 62 / 100, Graphics.FONT_XTINY,
                "Alert can't be armed", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 91 / 100, Graphics.FONT_XTINY,
                "Not a PLB replacement", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }

        // Instructions
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 30 / 100, Graphics.FONT_MEDIUM,
            "HOLD SELECT", Graphics.TEXT_JUSTIFY_CENTER);
        dc.setColor(Graphics.COLOR_LT_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 44 / 100, Graphics.FONT_XTINY,
            "to arm location alert", Graphics.TEXT_JUSTIFY_CENTER);

        // Current coordinates
        if (_hasFix) {
            dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 60 / 100, Graphics.FONT_XTINY,
                _lastLat.format("%.3f") + " N",
                Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, H * 68 / 100, Graphics.FONT_XTINY,
                (0.0 - _lastLon).format("%.3f") + " W",
                Graphics.TEXT_JUSTIFY_CENTER);

            dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 80 / 100, Graphics.FONT_XTINY,
                "GPS ready", Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            dc.setColor(Graphics.COLOR_RED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 65 / 100, Graphics.FONT_XTINY,
                "No GPS fix - can't send", Graphics.TEXT_JUSTIFY_CENTER);
        }

        // Disclaimer
        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 91 / 100, Graphics.FONT_XTINY,
            "Not a PLB replacement", Graphics.TEXT_JUSTIFY_CENTER);
    }

    hidden function _drawArmed(dc, W, H, cx) {
        // Flashing red background strip
        dc.setColor(Graphics.COLOR_RED, Graphics.COLOR_RED);
        dc.fillRectangle(0, H * 15 / 100, W, H * 20 / 100);

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 8 / 100, Graphics.FONT_SMALL,
            "ARMED", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_RED);
        dc.drawText(cx, H * 19 / 100, Graphics.FONT_NUMBER_MILD,
            _countdown.format("%d"), Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 45 / 100, Graphics.FONT_XTINY,
            "SELECT = SEND NOW", Graphics.TEXT_JUSTIFY_CENTER);
        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 55 / 100, Graphics.FONT_XTINY,
            "BACK = CANCEL", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 75 / 100, Graphics.FONT_XTINY,
            _lastLat.format("%.4f") + ", " + _lastLon.format("%.4f"),
            Graphics.TEXT_JUSTIFY_CENTER);
    }

    hidden function _drawSending(dc, W, H, cx) {
        dc.setColor(Graphics.COLOR_RED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 10 / 100, Graphics.FONT_SMALL,
            "SENDING...", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 35 / 100, Graphics.FONT_MEDIUM,
            "TRANSMITTING", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_LT_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 55 / 100, Graphics.FONT_XTINY,
            _lastLat.format("%.5f") + ", " + _lastLon.format("%.5f"),
            Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 70 / 100, Graphics.FONT_XTINY,
            "Attempt " + _sendCount, Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 85 / 100, Graphics.FONT_XTINY,
            "BACK = stop sending", Graphics.TEXT_JUSTIFY_CENTER);
    }

    hidden function _drawSent(dc, W, H, cx) {
        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 15 / 100, Graphics.FONT_MEDIUM,
            "LOCATION SENT", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 40 / 100, Graphics.FONT_XTINY,
            _lastLat.format("%.5f") + ", " + _lastLon.format("%.5f"),
            Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_LT_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 55 / 100, Graphics.FONT_XTINY,
            "Server accepted " + _acceptedCount + " of " + _sendCount, Graphics.TEXT_JUSTIFY_CENTER);

        // The server gives the same reply when no text went out.
        dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 65 / 100, Graphics.FONT_XTINY,
            "Contacts not confirmed", Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(cx, H * 74 / 100, Graphics.FONT_XTINY,
            _hasFix ? "In danger? Call 911" : "No GPS - last position", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 85 / 100, Graphics.FONT_XTINY,
            "Re-sending every 60s", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 92 / 100, Graphics.FONT_XTINY,
            "BACK = stop", Graphics.TEXT_JUSTIFY_CENTER);
    }

    hidden function _drawNotSent(dc as Graphics.Dc, W as Lang.Number, H as Lang.Number, cx as Lang.Number) as Void {
        _drawNotSentHeadline(dc, H * 22 / 100);

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 40 / 100, Graphics.FONT_XTINY,
            _failReason, Graphics.TEXT_JUSTIFY_CENTER);
        // The rider may need to read these out to 911.
        dc.drawText(cx, H * 51 / 100, Graphics.FONT_XTINY,
            _lastLat.format("%.5f") + ", " + _lastLon.format("%.5f"),
            Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_LT_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 63 / 100, Graphics.FONT_XTINY,
            "Accepted " + _acceptedCount + " of " + _sendCount, Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(cx, H * 73 / 100, Graphics.FONT_XTINY,
            _hasFix ? "Retrying every 60s" : "No GPS - last position", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 86 / 100, Graphics.FONT_XTINY,
            "BACK = stop", Graphics.TEXT_JUSTIFY_CENTER);
    }

    // ── Called by EmergencyDelegate ────────────────────────────────

    function armAlert() {
        if (_state != ST_IDLE) { return; }

        _readFix();
        if (_blockReason() != null) {
            _armRefused = true;
            WatchUi.requestUpdate();
            return;
        }

        _armRefused = false;
        _state = ST_ARMED;
        _countdown = 3;
        _timer.start(method(:onCountdown), 1000, true);
        WatchUi.requestUpdate();
    }

    function cancelAlert() {
        _timer.stop();
        _repeatTimer.stop();
        _attemptId++;  // drop any reply still on its way
        _state = ST_IDLE;
        _sendCount = 0;
        _acceptedCount = 0;
        _failReason = "";
        _armRefused = false;
        WatchUi.requestUpdate();
    }

    function sendNow() {
        _timer.stop();
        _doSend();
    }

    function onCountdown() {
        _countdown--;
        if (_countdown <= 0) {
            _timer.stop();
            _doSend();
        }
        WatchUi.requestUpdate();
    }

    hidden function _doSend() {
        _state = ST_SENDING;
        _sendCount++;
        _attemptId++;

        var payload = {
            "lat"  => _lastLat,
            "lon"  => _lastLon,
            "ts"   => System.getTimer(),
            "type" => "KITE_EMERGENCY",
            "msg"  => "Rider needs assistance"
        };

        var options = {
            :method       => Communications.HTTP_REQUEST_METHOD_POST,
            :headers      => {
                "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON
            },
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };

        Communications.makeWebRequest(
            API_URL,
            payload,
            options,
            new EmergencyReply(self, _attemptId).method(:onReply) as Lang.Method
        );
        _timer.start(method(:onReplyTimeout), REPLY_TIMEOUT_MS, false);

        // Start repeat timer
        _repeatTimer.start(method(:onRepeatSend), REPEAT_MS, true);

        WatchUi.requestUpdate();
    }

    function onRepeatSend() {
        _sendCount++;
        _attemptId++;

        _readFix();

        var payload = {
            "lat"  => _lastLat,
            "lon"  => _lastLon,
            "ts"   => System.getTimer(),
            "type" => "KITE_EMERGENCY_UPDATE",
            "msg"  => "Still needs assistance (update " + _sendCount + ")"
        };

        var options = {
            :method       => Communications.HTTP_REQUEST_METHOD_POST,
            :headers      => {
                "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON
            },
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };

        Communications.makeWebRequest(
            API_URL,
            payload,
            options,
            new EmergencyReply(self, _attemptId).method(:onReply) as Lang.Method
        );
        _timer.start(method(:onReplyTimeout), REPLY_TIMEOUT_MS, false);

        WatchUi.requestUpdate();
    }

    //! Only the latest attempt decides the screen, so a failed update after an
    //! accepted alert goes back to "not sent".
    function onEmergencyResponse(attemptId as Lang.Number, code as Lang.Number, data as Lang.Object or Null) as Void {
        if (attemptId != _attemptId) { return; }
        _timer.stop();
        if (EmergencyStatus.isAccepted(code, data)) {
            _acceptedCount++;
            _state = ST_SENT;
        } else {
            _failReason = EmergencyStatus.failureReason(code);
            _state = ST_NOT_SENT;
        }
        WatchUi.requestUpdate();
    }

    function onReplyTimeout() as Void {
        _failReason = "No reply in time";
        _state = ST_NOT_SENT;
        WatchUi.requestUpdate();
    }

    function getState() {
        return _state;
    }
}
