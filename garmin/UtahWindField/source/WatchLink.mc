using Toybox.WatchUi;
using Toybox.Application;
using Toybox.System;
using Toybox.Communications;
using Toybox.Lang;

//! This watch's link to a rider's account: the token that identifies it, the
//! code shown to pair it, and whether the rider has contacts to alert.
//! Has no timer of its own. EmergencyView calls tick() once a second.
class WatchLink {

    hidden const API_URL = "https://liftforecast.com/api/watch-pair";
    hidden const POLL_SECONDS = 5;
    hidden const REPLY_MS = 30000;
    hidden const TOKEN_KEY = "alert_token";
    hidden const PENDING_KEY = "alert_token_pending";  // code shown, not entered yet

    var code as Lang.String or Null = null;
    var error as Lang.String or Null = null;

    hidden var _token as Lang.String or Null = null;
    hidden var _pending as Lang.String or Null = null;
    hidden var _problem as Lang.String or Null = null;
    hidden var _requestId as Lang.Number = 0;
    hidden var _secondsLeft as Lang.Number = 0;
    hidden var _pollIn as Lang.Number = 0;
    hidden var _checking as Lang.Boolean = false;
    hidden var _checkedAt as Lang.Number = 0;

    function initialize() {
        _token = Application.Storage.getValue(TOKEN_KEY) as Lang.String or Null;
        _pending = Application.Storage.getValue(PENDING_KEY) as Lang.String or Null;
    }

    function getToken() as Lang.String or Null {
        return _token;
    }

    //! Why the server couldn't text anyone, or null when it can. Also null when
    //! that isn't known, so an unanswered check never blocks an alert.
    function blockReason() as Lang.String or Null {
        return _token == null ? "Watch not paired" : _problem;
    }

    //! Asks the server whether this watch is paired and has contacts.
    function check() as Void {
        if (_token == null && _pending == null) { return; }
        if (_checking) {
            if (System.getTimer() - _checkedAt < REPLY_MS) { return; }
            _newRequest();  // an answer that never came must not stop later checks
        }
        _checking = true;
        _checkedAt = System.getTimer();
        post(API_URL, { "action" => "status" }, method(:onStatus), _requestId);
    }

    function startPairing() as Void {
        code = null;
        error = null;
        var device = System.getDeviceSettings().uniqueIdentifier;
        if (device == null) {
            error = "This watch has no ID";
            return;
        }
        _newRequest();
        _secondsLeft = 30;  // for the reply
        post(API_URL, { "action" => "start", "device" => device }, method(:onStart), _requestId);
    }

    //! Keeps the pending token, in case the rider already entered the code.
    function stopPairing() as Void {
        _newRequest();
        code = null;
    }

    function tick() as Void {
        if (error != null) { return; }
        _secondsLeft--;
        if (_secondsLeft <= 0) {
            error = code == null ? "No reply in time" : "Code expired";
            stopPairing();
            return;
        }
        if (code == null) { return; }
        _pollIn--;
        if (_pollIn <= 0) {
            _pollIn = POLL_SECONDS;
            check();
        }
    }

    function onStart(requestId as Lang.Number, responseCode as Lang.Number, data as Lang.Object or Null) as Void {
        if (requestId != _requestId) { return; }
        var token = EmergencyStatus.text(data, "token");
        var letters = EmergencyStatus.text(data, "code");
        var seconds = EmergencyStatus.number(data, "expires_in");
        if (responseCode != 200 || token == null || letters == null || seconds == null) {
            error = responseCode < 0 ? EmergencyStatus.failureReason(responseCode) : "Couldn't get code (" + responseCode + ")";
        } else {
            _pending = token;
            Application.Storage.setValue(PENDING_KEY, token);
            code = letters.substring(0, 4) + "-" + letters.substring(4, 8);
            _secondsLeft = seconds;
            _pollIn = POLL_SECONDS;
        }
        WatchUi.requestUpdate();
    }

    function onStatus(requestId as Lang.Number, responseCode as Lang.Number, data as Lang.Object or Null) as Void {
        if (requestId != _requestId) { return; }
        _checking = false;
        if (responseCode != 200) { return; }
        var state = EmergencyStatus.field(data, "state");
        if ("paired".equals(state)) {
            if (_token == null) {
                _token = _pending;
                Application.Storage.setValue(TOKEN_KEY, _token);
                _forgetPending();
            }
            var reason = EmergencyStatus.field(data, "reason");
            if ("no_contacts".equals(reason)) {
                _problem = "No emergency contacts";
            } else if ("texting_not_set_up".equals(reason)) {
                _problem = "Texting not set up";
            } else {
                _problem = null;
            }
            code = null;
        } else if ("unknown".equals(state)) {
            if (_token != null) {
                _token = null;
                Application.Storage.deleteValue(TOKEN_KEY);
            } else {
                _forgetPending();
                if (code != null) { error = "Code expired"; }
            }
            _problem = null;
            code = null;
        }
        WatchUi.requestUpdate();
    }

    hidden function _forgetPending() as Void {
        _pending = null;
        Application.Storage.deleteValue(PENDING_KEY);
    }

    //! Ignores replies to anything asked before now.
    hidden function _newRequest() as Void {
        _requestId++;
        _checking = false;
    }

    //! Sends a request as this watch. callback gets (requestId, code, data).
    function post(url as Lang.String, body as Lang.Dictionary<Lang.Object, Lang.Object>, callback as Lang.Method, requestId as Lang.Number) as Void {
        var headers = { "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON };
        var token = _token != null ? _token : _pending;
        if (token != null) { headers["Authorization"] = "Bearer " + token; }
        var options = {
            :method       => Communications.HTTP_REQUEST_METHOD_POST,
            :headers      => headers,
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        Communications.makeWebRequest(
            url,
            body,
            options,
            new EmergencyReply(callback, requestId).method(:onReply) as Lang.Method
        );
    }
}
