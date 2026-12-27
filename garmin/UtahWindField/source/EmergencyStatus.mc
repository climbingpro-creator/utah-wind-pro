using Toybox.Lang;
using Toybox.Position;

//! Rules that decide what the emergency screen may claim.
//! Kept free of drawing and network code so they can be tested alone.
module EmergencyStatus {

    //! One value from a reply, or null when the reply isn't what we expect.
    function field(data as Lang.Object or Null, name as Lang.String) as Lang.Object or Null {
        if (!(data instanceof Lang.Dictionary)) { return null; }
        return data[name] as Lang.Object or Null;
    }

    //! Null unless the value is a number, because using text as one crashes the app.
    function number(data as Lang.Object or Null, name as Lang.String) as Lang.Number or Null {
        var value = field(data, name);
        return value instanceof Lang.Number ? value as Lang.Number : null;
    }

    //! Null unless the value is text.
    function text(data as Lang.Object or Null, name as Lang.String) as Lang.String or Null {
        var value = field(data, name);
        return value instanceof Lang.String ? value as Lang.String : null;
    }

    //! True only when the text service accepted a text for at least one contact.
    //! That doesn't prove the text arrived.
    function isAccepted(code as Lang.Number, data as Lang.Object or Null) as Lang.Boolean {
        if (code != 200 || !"armed_and_sent".equals(field(data, "status"))) { return false; }
        var accepted = number(data, "contacts_accepted");
        return accepted != null && accepted > 0;
    }

    //! Short, plain reason for a reply that was not accepted.
    function failureReason(code as Lang.Number) as Lang.String {
        if (code == -104) { return "No phone connection"; }
        if (code == -2 || code == -3 || code == -300) { return "No reply in time"; }
        if (code == 401) { return "Watch not paired"; }
        if (code == 409) { return "No emergency contacts"; }
        if (code == 429) { return "Too many alerts"; }
        if (code == 502) { return "Texts not accepted"; }
        if (code == 503) { return "Texting unavailable"; }
        if (code == 200) { return "Server didn't confirm"; }
        if (code >= 400) { return "Server error (" + code + ")"; }
        return "Send failed (" + code + ")";
    }

    //! A last-known position can be hours old, so it is not a valid fix.
    function isValidFix(accuracy as Lang.Number or Null) as Lang.Boolean {
        return accuracy != null && accuracy >= Position.QUALITY_POOR;
    }
}
