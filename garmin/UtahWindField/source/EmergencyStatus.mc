using Toybox.Lang;
using Toybox.Position;

//! Rules that decide what the emergency screen may claim.
//! Kept free of drawing and network code so they can be tested alone.
module EmergencyStatus {

    //! True only when the server's own "accepted" reply came back.
    //! This does not prove a text reached anyone: the server sends the same
    //! reply when its database write or the SMS provider fails.
    function isAccepted(code as Lang.Number, data as Lang.Object or Null) as Lang.Boolean {
        if (code != 200 || !(data instanceof Lang.Dictionary)) { return false; }
        var status = data["status"] as Lang.Object or Null;
        return "armed_and_sent".equals(status);
    }

    //! Short, plain reason for a reply that was not accepted.
    function failureReason(code as Lang.Number) as Lang.String {
        if (code == -104) { return "No phone connection"; }
        if (code == -2 || code == -3 || code == -300) { return "No reply in time"; }
        if (code == 401 || code == 403) { return "Server refused (" + code + ")"; }
        if (code == 200) { return "Server didn't confirm"; }
        if (code >= 400) { return "Server error (" + code + ")"; }
        return "Send failed (" + code + ")";
    }

    //! A last-known position can be hours old, so it is not a valid fix.
    function isValidFix(accuracy as Lang.Number or Null) as Lang.Boolean {
        return accuracy != null && accuracy >= Position.QUALITY_POOR;
    }
}
