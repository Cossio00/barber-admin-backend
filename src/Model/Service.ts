class Service{

    private serviceid: string;
    private serviceclientid: string;
    private serviceuserid: string;
    private servicedate: string;
    private servicecategoryid: Number;
    private serviceduration: Number;
    private servicevalue: Number;
    private servicestatus: string;

    constructor(body: Service){
        this.serviceid = body.serviceid
        this.serviceclientid = body.serviceclientid;
        this.serviceuserid = body.serviceuserid;
        this.servicedate = body.servicedate;
        this.servicecategoryid = body.servicecategoryid;
        this.serviceduration = body.serviceduration;
        this.servicevalue = body.servicevalue;
        this.servicestatus = body.servicestatus;   
    }

    getServiceId(){
        return this.serviceid;
    }

    getServiceClient(){
        return this.serviceclientid;
    }

    getServiceUser(){
        return this.serviceuserid;
    }

    getServiceDate(){
        return this.servicedate;
    }

    getServiceCategory(){
        return this.servicecategoryid;
    }
    
    getServiceDuration(){
        return this.serviceduration;
    }

    getServiceValue(){
        return this.servicevalue;
    }

    getServiceStatus(){
        return this.servicestatus;
    }

    setServiceId(id : string){
        this.serviceid = id;
    }

    setServiceClient(serviceClientId: string){
        this.serviceclientid = serviceClientId;
    }

    setServiceUser(serviceUserId: string){
        this.serviceuserid = serviceUserId;
    }
    
    setServiceDate(serviceDate: string){
        this.servicedate = serviceDate;
    }

    setServiceCategory(serviceCategoryId: Number){
        this.servicecategoryid = serviceCategoryId;
    }

    setServiceDuration(serviceDuration: Number){
        this.serviceduration = serviceDuration;
    }
    
    setServiceValue(serviceValue: Number){
        this.servicevalue = serviceValue;
    }
    
    setServiceStatus(serviceStatus: string){
        this.servicestatus = serviceStatus;
    }
}

class Services{

    private services: Array<Service>;

    constructor(){
        this.services = [];
    }

    add(service: Service){
        this.services.push(service);
    }

    list(){
        return this.services;
    }
}

export {Service, Services};