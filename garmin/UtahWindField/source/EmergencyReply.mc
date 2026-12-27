using Toybox.Lang;

//! Ties a server reply to the request that asked for it, so a late reply to an
//! older or cancelled one can't be taken for a newer one's.
class EmergencyReply {

    hidden var _callback as Lang.Method;
    hidden var _requestId as Lang.Number;

    function initialize(callback as Lang.Method, requestId as Lang.Number) {
        _callback = callback;
        _requestId = requestId;
    }

    function onReply(code as Lang.Number, data as Lang.Object or Null) as Void {
        _callback.invoke(_requestId, code, data);
    }
}
