using Toybox.WatchUi;
using Toybox.Graphics;
using Toybox.Application;
using Toybox.System;
using Toybox.Activity;
using Toybox.Timer;
using Toybox.Lang;

//! Screen 6 — Emergency Location Sender
//!
//! Press SELECT to arm, then SELECT again to confirm and send.
//! Sends GPS coordinates to the LiftForecast server, which texts the
//! rider's own emergency contacts. SELECT shows a pairing code first if this
//! watch isn't linked to a rider yet.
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
    hidden const REPEAT_SECONDS = 60;  // re-send while active
    hidden const REPLY_SECONDS = 30;
    hidden const RESUME_REPEAT_SECONDS = 10;

    // States
    hidden const ST_IDLE     = 0;
    hidden const ST_ARMED    = 1;  // counting down
    hidden const ST_SENDING  = 2;  // actively transmitting
    hidden const ST_SENT     = 3;  // latest reply: server accepted it
    hidden const ST_NOT_SENT = 4;  // latest attempt failed; still retrying
    hidden const ST_PAIRING  = 5;  // getting or showing a pairing code
    hidden const ST_STOPPING = 6;  // telling contacts the alert was stopped
    hidden const ST_STOPPED  = 7;  // showing whether they were told

    hidden var _state as Lang.Number = 0;  // ST_IDLE
    hidden var _countdown = 3;
    // The only timer here. Garmin's default limit is 3 per app, and a session
    // already uses one.
    hidden var _timer;
    hidden var _replyIn as Lang.Number = 0;   // seconds left to wait; 0 = not waiting
    hidden var _repeatIn as Lang.Number = 0;
    hidden var _sendCount as Lang.Number = 0;
    hidden var _lastLat as Lang.Float = 0.0;
    hidden var _lastLon as Lang.Float = 0.0;
    hidden var _acceptedCount as Lang.Number = 0;
    hidden var _attemptId as Lang.Number = 0;  // never reused, unlike _sendCount
    hidden var _failReason as Lang.String = "";
    hidden var _hasFix as Lang.Boolean = false;
    hidden var _fixAt as Lang.Number or Null = null;  // System.getTimer() at the last valid fix
    hidden var _armRefused as Lang.Boolean = false;
    hidden var _link as WatchLink;
    hidden var _contactsAccepted as Lang.Number = 0;
    hidden var _contactsTotal as Lang.Number = 0;
    hidden var _stopSent as Lang.Boolean = false;
    hidden var _stoppedFrom as Lang.Number = 0;  // state to go back to if the rider changes their mind
    hidden var _stopFailed as Lang.Boolean = false;

    function initialize() {
        View.initialize();
        _timer = new Timer.Timer();
        _link = new WatchLink();
    }

    function onShow() {
        if (_state == ST_IDLE) { _link.check(); }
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
        } else if (_state == ST_PAIRING) {
            _drawPairing(dc, H, cx);
        } else {
            _drawStopped(dc, H, cx);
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
            _fixAt = System.getTimer();
        }
    }

    //! Why the alert can't be armed right now, or null when it can.
    hidden function _blockReason() as Lang.String or Null {
        if (!_isConnected()) { return "No phone connection"; }
        if (_link.blockReason() != null) { return _link.blockReason(); }
        if (!_hasFix) { return "No GPS fix"; }
        return null;
    }

    //! LTE watches can send without a phone.
    hidden function _isConnected() as Lang.Boolean {
        var ds = System.getDeviceSettings();
        return ds != null && (ds.phoneConnected || ds.connectionAvailable);
    }

    hidden function _drawNotSentHeadline(dc as Graphics.Dc, y as Lang.Number) as Void {
        _drawRedFit(dc, y, "NOT SENT - CALL 911");
    }

    //! Draws red text in the largest font that fits. A round screen is only 83%
    //! as wide at 22% of its height, the highest this is drawn.
    hidden function _drawRedFit(dc as Graphics.Dc, y as Lang.Number, text as Lang.String) as Void {
        var fonts = [Graphics.FONT_MEDIUM, Graphics.FONT_SMALL, Graphics.FONT_TINY] as Lang.Array<Graphics.FontDefinition>;
        var font = Graphics.FONT_XTINY;
        for (var i = 0; i < fonts.size(); i++) {
            if (dc.getTextWidthInPixels(text, fonts[i]) <= dc.getWidth() * 78 / 100) {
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

        // Instructions, or what the rider must set up first
        var problem = _link.blockReason();
        var instruction = "to arm location alert";
        if (problem != null) {
            instruction = _link.getToken() == null ? "SELECT = get pairing code" : "See liftforecast.com";
            _drawRedFit(dc, H * 30 / 100, problem);
        } else {
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 30 / 100, Graphics.FONT_MEDIUM,
                "HOLD SELECT", Graphics.TEXT_JUSTIFY_CENTER);
        }
        dc.setColor(Graphics.COLOR_LT_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 44 / 100, Graphics.FONT_XTINY,
            instruction, Graphics.TEXT_JUSTIFY_CENTER);
        if (_link.error != null) {
            dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 52 / 100, Graphics.FONT_XTINY,
                _link.error, Graphics.TEXT_JUSTIFY_CENTER);
        }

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
            "Texted " + _contactsAccepted + " of " + _contactsTotal + " contacts", Graphics.TEXT_JUSTIFY_CENTER);

        // The text service took the text. Nobody knows yet if it arrived.
        dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 65 / 100, Graphics.FONT_XTINY,
            "Delivery not confirmed", Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(cx, H * 74 / 100, Graphics.FONT_XTINY,
            _hasFix ? "In danger? Call 911" : "No GPS - last position", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_DK_GRAY, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 85 / 100, Graphics.FONT_XTINY,
            "New text every 5 min", Graphics.TEXT_JUSTIFY_CENTER);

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

    hidden function _drawPairing(dc as Graphics.Dc, H as Lang.Number, cx as Lang.Number) as Void {
        dc.setColor(Graphics.COLOR_YELLOW, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 10 / 100, Graphics.FONT_SMALL,
            "PAIR WATCH", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        if (_link.code == null) {
            dc.drawText(cx, H * 40 / 100, Graphics.FONT_XTINY,
                "Getting a code...", Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            dc.drawText(cx, H * 28 / 100, Graphics.FONT_MEDIUM,
                _link.code, Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(Graphics.COLOR_LT_GRAY, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 46 / 100, Graphics.FONT_XTINY,
                "Enter within 10 min at", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, H * 54 / 100, Graphics.FONT_XTINY,
                "liftforecast.com > Watch", Graphics.TEXT_JUSTIFY_CENTER);
        }

        dc.setColor(Graphics.COLOR_RED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 68 / 100, Graphics.FONT_XTINY,
            "Can't send alerts yet", Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(cx, H * 76 / 100, Graphics.FONT_XTINY,
            "In danger? Call 911", Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 88 / 100, Graphics.FONT_XTINY,
            "BACK = close", Graphics.TEXT_JUSTIFY_CENTER);
    }

    hidden function _drawStopped(dc as Graphics.Dc, H as Lang.Number, cx as Lang.Number) as Void {
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 15 / 100, Graphics.FONT_SMALL,
            "ALERT STOPPED", Graphics.TEXT_JUSTIFY_CENTER);
        if (_state == ST_STOPPING) {
            dc.drawText(cx, H * 45 / 100, Graphics.FONT_XTINY,
                "Telling contacts...", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, H * 74 / 100, Graphics.FONT_XTINY,
                "SELECT = send again", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }

        if (_stopFailed) {
            _drawRedFit(dc, H * 35 / 100, "CONTACTS NOT TOLD");
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, H * 48 / 100, Graphics.FONT_XTINY,
                _failReason, Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, H * 58 / 100, Graphics.FONT_XTINY,
                "Call them if you're safe", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, H * 74 / 100, Graphics.FONT_XTINY,
                "SELECT = try again", Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            dc.drawText(cx, H * 45 / 100, Graphics.FONT_XTINY,
                _contactsTotal == 0 ? "Nobody had been texted" : "Told " + _contactsAccepted + " of " + _contactsTotal + " contacts",
                Graphics.TEXT_JUSTIFY_CENTER);
        }
        dc.setColor(Graphics.COLOR_GREEN, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, H * 84 / 100, Graphics.FONT_XTINY,
            "BACK = close", Graphics.TEXT_JUSTIFY_CENTER);
    }

    // ── Called by EmergencyDelegate ────────────────────────────────

    function onSelectPressed() as Void {
        if (_state == ST_IDLE) {
            armAlert();
        } else if (_state == ST_ARMED) {
            sendNow();
        } else if (_state == ST_STOPPING) {
            _resumeAlert();
        } else if (_state == ST_STOPPED && _stopFailed) {
            _tellContactsStopped();
        }
    }

    //! Returns false when there is nothing to close or stop.
    function onBackPressed() as Lang.Boolean {
        if (_state == ST_IDLE) { return false; }
        if (_state == ST_SENDING || _state == ST_SENT || _state == ST_NOT_SENT) {
            _stopAlert();
        } else if (_state != ST_STOPPING) {
            if (_state == ST_PAIRING) { _link.stopPairing(); }
            _reset();
        }
        return true;
    }

    function armAlert() {
        if (_state != ST_IDLE) { return; }

        if (_link.getToken() == null && _isConnected()) {
            _state = ST_PAIRING;
            _link.startPairing();
            _timer.start(method(:onTick), 1000, true);
            WatchUi.requestUpdate();
            return;
        }

        _readFix();
        if (_blockReason() != null) {
            _armRefused = true;
            _link.check();  // the rider may have just added a contact
            WatchUi.requestUpdate();
            return;
        }

        _armRefused = false;
        _state = ST_ARMED;
        _countdown = 3;
        _timer.start(method(:onTick), 1000, true);
        WatchUi.requestUpdate();
    }

    function sendNow() {
        _send("KITE_EMERGENCY", "Rider needs assistance");
        _repeatIn = REPEAT_SECONDS;
    }

    function onTick() as Void {
        if (_state == ST_PAIRING) {
            _link.tick();
            if (_link.code == null && (_link.getToken() != null || _link.error != null)) { _reset(); }
        } else if (_state == ST_ARMED) {
            _countdown--;
            if (_countdown <= 0) { sendNow(); }
        } else {
            if (_replyIn > 0) {
                _replyIn--;
                if (_replyIn == 0) { _onNoReply(); }
            }
            if (_repeatIn > 0) {
                _repeatIn--;
                if (_repeatIn == 0) {
                    _repeatIn = REPEAT_SECONDS;
                    _send("KITE_EMERGENCY_UPDATE", "Still needs assistance (update " + (_sendCount + 1) + ")");
                }
            }
        }
        WatchUi.requestUpdate();
    }

    hidden function _send(type as Lang.String, msg as Lang.String) as Void {
        if (_sendCount == 0) { _state = ST_SENDING; }
        _sendCount++;
        _readFix();
        _post({
            "lat"  => _lastLat,
            "lon"  => _lastLon,
            "fix"  => _hasFix,
            // Whole seconds. -1 = unknown, so the text says the position may be old.
            "fix_age" => _fixAt != null ? (System.getTimer() - _fixAt) / 1000 : -1,
            "ts"   => System.getTimer(),
            "type" => type,
            "msg"  => msg
        });
    }

    hidden function _post(payload as Lang.Dictionary<Lang.Object, Lang.Object>) as Void {
        _attemptId++;
        _replyIn = REPLY_SECONDS;
        _link.post(API_URL, payload, method(:onEmergencyResponse), _attemptId);
        WatchUi.requestUpdate();
    }

    //! Waits for an alert still on its way, so contacts can't get "needs help"
    //! after "stopped".
    hidden function _stopAlert() as Void {
        _repeatIn = 0;
        _stoppedFrom = _state;
        _state = ST_STOPPING;
        _stopSent = false;
        if (_replyIn == 0) { _tellContactsStopped(); }
        WatchUi.requestUpdate();
    }

    //! For a rider who pressed BACK by mistake, without waiting for an answer.
    hidden function _resumeAlert() as Void {
        if (!_stopSent) {
            // Contacts weren't told, so the alert still on its way stands.
            _state = _stoppedFrom;
            _repeatIn = REPEAT_SECONDS;
        } else {
            _sendCount = 0;
            _acceptedCount = 0;
            sendNow();
            // "Stopped" could reach the server after this alert. If it does, the
            // next update texts contacts again, so don't wait the full minute.
            _repeatIn = RESUME_REPEAT_SECONDS;
        }
        WatchUi.requestUpdate();
    }

    hidden function _tellContactsStopped() as Void {
        _state = ST_STOPPING;
        _stopSent = true;
        _post({ "type" => "KITE_EMERGENCY_CANCEL" });
    }

    hidden function _showStopped(failReason as Lang.String or Null) as Void {
        _state = ST_STOPPED;
        _stopFailed = failReason != null;
        _failReason = failReason != null ? failReason : "";
    }

    hidden function _reset() as Void {
        _timer.stop();
        _attemptId++;  // drop any reply still on its way
        _state = ST_IDLE;
        _replyIn = 0;
        _repeatIn = 0;
        _sendCount = 0;
        _acceptedCount = 0;
        _failReason = "";
        _armRefused = false;
        _link.check();
        WatchUi.requestUpdate();
    }

    //! Only the latest attempt decides the screen, so a failed update after an
    //! accepted alert goes back to "not sent".
    function onEmergencyResponse(attemptId as Lang.Number, code as Lang.Number, data as Lang.Object or Null) as Void {
        if (attemptId != _attemptId) { return; }
        _replyIn = 0;
        if (_state == ST_STOPPING || _state == ST_STOPPED) {
            if (!_stopSent) {
                _tellContactsStopped();
            } else if (code == 200 && "cancelled".equals(EmergencyStatus.field(data, "status"))) {
                _readContacts(data, "contacts_told");
                _showStopped(null);
            } else {
                _showStopped(EmergencyStatus.failureReason(code));
            }
        } else if (EmergencyStatus.isAccepted(code, data)) {
            _acceptedCount++;
            _readContacts(data, "contacts_accepted");
            _state = ST_SENT;
        } else {
            _failReason = EmergencyStatus.failureReason(code);
            _state = ST_NOT_SENT;
        }
        WatchUi.requestUpdate();
    }

    hidden function _readContacts(data as Lang.Object or Null, name as Lang.String) as Void {
        var reached = EmergencyStatus.number(data, name);
        var total = EmergencyStatus.number(data, "contacts_total");
        _contactsAccepted = reached != null ? reached : 0;
        _contactsTotal = total != null ? total : _contactsAccepted;
    }

    hidden function _onNoReply() as Void {
        if (_state != ST_STOPPING) {
            _failReason = "No reply in time";
            _state = ST_NOT_SENT;
        } else if (!_stopSent) {
            _tellContactsStopped();
        } else {
            _showStopped("No reply in time");
        }
    }

    function getState() {
        return _state;
    }
}
