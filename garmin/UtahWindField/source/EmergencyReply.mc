using Toybox.Lang;

//! Ties a server reply to the attempt that asked for it, so a late reply to an
//! older or cancelled attempt can't mark a newer one as sent.
class EmergencyReply {

    hidden var _view as EmergencyView;
    hidden var _attemptId as Lang.Number;

    function initialize(view as EmergencyView, attemptId as Lang.Number) {
        _view = view;
        _attemptId = attemptId;
    }

    function onReply(code as Lang.Number, data as Lang.Object or Null) as Void {
        _view.onEmergencyResponse(_attemptId, code, data);
    }
}
