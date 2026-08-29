import { HttpClient, HttpHeaders } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { UserService } from './user.service';

@Injectable({
  providedIn: 'root',
})
export class ActivityLogService {
  private userService = inject(UserService);

  user_name: string = ''; // replaced with the login response detail - (username)
  usertoken: string = (typeof window !== 'undefined' ? localStorage.getItem('Token') : null) || ''; // replaced with the login response detail - (token)

  constructor(private http: HttpClient) {
    this.userService.user$.pipe().subscribe((user: any) => {
      if (user) {
        const user = this.userService.getUser();
        this.user_name = user?.username || '';
      }
    });
  }

  // These endpoints scope to the logged-in user server-side (via the auth
  // token) and take no username in the URL — appending one 404'd (or, for
  // Tag/Reminder/Inquiry, pointed at a path that doesn't exist at all: the
  // chip's action value is the singular form, the real route is plural).
  // Maps action -> real URL path.
  private static readonly SELF_SCOPED_ACTIONS: Record<string, string> = {
    survey_rep_history_username: 'survey_rep_history_username/',
    'history-spartialunit-attrib-username': 'history-spartialunit-attrib-username/',
    tag: 'tags/',
    reminder: 'reminders/',
    inquiry: 'inquiries/',
    'sl-rights-activity': 'sl-rights-activity/',
    'la-mortgage-activity': 'la-mortgage-activity/',
    'la-responsibility-activity': 'la-responsibility-activity/',
    'sl-admin-restrict-activity': 'sl-admin-restrict-activity/',
    report_generation: 'report_generation/',
    export: 'export/',
    print: 'print/',
    login_logout: 'login_logout/',
    feature_change_delete: 'feature_change_delete/',
  };

  // Method to add layers
  GetACtivityLogTableData(selectedchip: string): Observable<any> {
    const headers = new HttpHeaders({
      Authorization: `Token ${this.usertoken}`,
    });
    const path =
      ActivityLogService.SELF_SCOPED_ACTIONS[selectedchip] ??
      `${selectedchip}/${this.user_name}/`;
    return this.http.get<any>(environment.API_URL + path, { headers });
  }
}
